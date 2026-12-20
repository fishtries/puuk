"""Publish verified Telegram import artifacts using the catalog's identities."""
from contextlib import closing, nullcontext
from dataclasses import fields
import hashlib
import json
from pathlib import Path
import shutil
import tempfile
import uuid

import db
from metadata import AudioMetadata, clean_cover_bytes, read_audio_metadata
from repositories import delivery
from repositories.albums import normalize_text
from repositories.artist_credits import CreditSource
from repositories.base import bump_catalog_version, get_connection, read_connection
from repositories.share_entities import claim_track_identity
from services.media_locations import resolve_import_album


def prepare_playlist(owner_id, source, title):
    with closing(get_connection()) as conn, conn:
        conn.execute('BEGIN IMMEDIATE')
        current = conn.execute('SELECT playlist_id FROM telegram_playlist_imports WHERE user_id=? AND source=?',
                               (owner_id, source)).fetchone()
        if current:
            return current[0], False
        playlist_id = conn.execute('INSERT INTO playlists(name,user_id,is_public) VALUES (?,?,0)',
                                   (title[:100], owner_id)).lastrowid
        conn.execute('INSERT INTO telegram_playlist_imports VALUES (?,?,?)', (owner_id, source, playlist_id))
        return playlist_id, True


def cancel_playlist(owner_id, playlist_id):
    with closing(get_connection()) as conn, conn:
        conn.execute('DELETE FROM playlists WHERE id=? AND user_id=?', (playlist_id, owner_id))


def save_result(owner_id, kind, result_id):
    if kind == 'album':
        with closing(get_connection()) as conn, conn:
            conn.execute('INSERT OR IGNORE INTO user_saved_albums(user_id,album_id,saved_at) VALUES (?,?,CURRENT_TIMESTAMP)',
                         (owner_id, int(result_id)))
    elif kind == 'track':
        db.add_favorite(owner_id, result_id, provenance='import')
    elif kind == 'playlist':
        with closing(get_connection()) as conn, conn:
            conn.execute("""INSERT OR IGNORE INTO user_saved_playlists(user_id,playlist_id)
                SELECT user_id,id FROM playlists WHERE user_id=? AND id=?""", (owner_id, int(result_id)))


def is_saved(owner_id, kind, result_id):
    if kind == 'track':
        return db.is_favorite(owner_id, result_id)
    if kind == 'album':
        return int(result_id) in saved_album_ids(owner_id)
    if kind == 'playlist':
        with closing(get_connection()) as conn:
            return conn.execute('SELECT 1 FROM user_saved_playlists WHERE user_id=? AND playlist_id=?',
                                (owner_id, int(result_id))).fetchone() is not None
    return False


def saved_album_ids(owner_id):
    with closing(get_connection()) as conn:
        return {row[0] for row in conn.execute('SELECT album_id FROM user_saved_albums WHERE user_id=?',
                                             (owner_id,))}


def album_cover(album_id, *, conn=None):
    with read_connection(conn) as conn:
        row = conn.execute('SELECT image,mime FROM telegram_album_covers WHERE album_id=?', (album_id,)).fetchone()
        return tuple(row) if row else (None, None)


def track_cover(track_id, *, preferred=False, conn=None):
    with read_connection(conn) as conn:
        row = conn.execute('SELECT image,mime FROM telegram_track_covers WHERE track_id=?',
                           (track_id,)).fetchone()
        if row and preferred and not _catalog_metadata_exists(conn, track_id):
            return None, None
        return tuple(row) if row else (None, None)


def resolve_import_cover(track_id, album_id, *, conn=None):
    """Choose preferred track, album or regular track art in one snapshot."""
    if not album_id:
        return track_cover(track_id, conn=conn)
    with read_connection(conn) as conn:
        # SQLite can get the BLOB length without loading the image. Only read
        # the track bytes when they win, even if both covers are available.
        track = conn.execute('SELECT length(image) FROM telegram_track_covers WHERE track_id=?',
                             (track_id,)).fetchone()
        if track and _catalog_metadata_exists(conn, track_id) and track[0]:
            return track_cover(track_id, conn=conn)
        album = album_cover(album_id, conn=conn)
        if album[0] or not track:
            return album
        return track_cover(track_id, conn=conn)


def store_track_cover(conn, track_id, image, mime):
    changed = conn.execute("""INSERT INTO telegram_track_covers VALUES (?,?,?)
        ON CONFLICT(track_id) DO UPDATE SET image=excluded.image,mime=excluded.mime
        WHERE image<>excluded.image OR mime<>excluded.mime""", (track_id, image, mime)).rowcount
    if changed:
        conn.execute('UPDATE tracks SET cover_version=COALESCE(cover_version,0)+1,cover_color=NULL WHERE id=?',
                     (track_id,))
        bump_catalog_version(conn)
    return bool(changed)


CATALOG_FIELDS = ('title', 'artist', 'album_artist', 'year', 'genre', 'track_number', 'disc_number')
CATALOG_REVISION_FIELDS = (*CATALOG_FIELDS, 'album_id', 'cover_version', 'file_path', 'file_size', 'file_mtime_ns')


def _catalog_metadata_exists(conn, track_id):
    return conn.execute("""SELECT 1 FROM telegram_track_imports
        WHERE track_id=? AND source GLOB 'vk:track:*' AND json_extract(evidence, '$.catalog_metadata') IS NOT NULL
        LIMIT 1""", (track_id,)).fetchone() is not None


def has_catalog_metadata(track_id):
    with closing(get_connection()) as conn:
        return _catalog_metadata_exists(conn, track_id)


def _vk_metadata_target(conn, user, track_id, source_key):
    if not source_key.startswith('vk:track:'):
        return None, None
    imported = conn.execute('SELECT evidence,sha256 FROM telegram_track_imports WHERE source=? AND track_id=?',
                            (source_key, track_id)).fetchone()
    track = db.get_track(track_id, conn=conn) if imported else None
    if not track or (user.get('role') != 'admin' and track['added_by_user_id'] != user['id']):
        return None, None
    return track, imported


def vk_metadata_target(user, track_id, source_key):
    with closing(get_connection()) as conn:
        track, _ = _vk_metadata_target(conn, user, track_id, source_key)
        return track


def update_vk_metadata(user, track_id, source_key, before, edition, cover_path, *, keep_album=False):
    image, mime = clean_cover_bytes(Path(cover_path).read_bytes())
    with closing(get_connection()) as conn, conn:
        conn.execute('BEGIN IMMEDIATE')
        track, imported = _vk_metadata_target(conn, user, track_id, source_key)
        if (track is None or any(track[field] != before[field] for field in CATALOG_REVISION_FIELDS)
                or track['duration'] != before['duration']):
            return False

        meta = AudioMetadata(**{field.name: track[field.name] for field in fields(AudioMetadata)
                                if field.name in track and track[field.name] is not None})
        release_fields = {'album_artist', 'track_number', 'disc_number'} if keep_album else set()
        for field in CATALOG_FIELDS:
            if field not in release_fields and (value := edition.get(field)):
                setattr(meta, field, value)
        album_id = track['album_id']
        if not keep_album and (album := edition.get('album')):
            album_id = resolve_import_album(track_id, album, meta.album_artist, year=meta.year,
                                            artist_source=CreditSource('provider', [meta.album_artist])
                                            if meta.album_artist else None, conn=conn)
        db.update_track_metadata_from_audio(
            track_id, meta, album_id=album_id,
            artist_source=CreditSource('provider', [meta.artist]),
            album_artist_source=CreditSource('provider', [meta.album_artist]) if meta.album_artist and not keep_album else None,
            conn=conn,
        )
        cover_changed = store_track_cover(conn, track_id, image, mime)
        evidence = json.loads(imported['evidence'])
        if not cover_changed and not evidence.get('catalog_metadata'):
            # The visible cover can change precedence even if these bytes were already stored.
            conn.execute('UPDATE tracks SET cover_version=COALESCE(cover_version,0)+1,cover_color=NULL WHERE id=?',
                         (track_id,))
            bump_catalog_version(conn)
        evidence['catalog_metadata'] = edition['source']
        conn.execute('UPDATE telegram_track_imports SET evidence=? WHERE source=?',
                     (json.dumps(evidence, ensure_ascii=False), source_key))
        return True


def find_release_flac(source, music_dir):
    song = source.get('song') or {}
    if not song.get('album_name') or not song.get('preview_url'):
        return None
    with closing(get_connection()) as conn:
        rows = conn.execute("""SELECT t.id,t.file_path,t.title FROM tracks t JOIN albums a ON a.id=t.album_id
            WHERE a.title_normalized=? AND a.album_artist_normalized=?
            AND (t.album_track_position=? OR t.track_number=?)
            AND lower(t.file_path) LIKE '%.flac'""",
                            (normalize_text(song['album_name']), normalize_text(song['album_artist']),
                             song['track_number'], str(song['track_number']))).fetchall()
    normalized = normalize_text(song['name'])
    matches = [row for row in rows if normalize_text(row['title']) == normalized]
    if len(matches) != 1:
        return None
    row = matches[0]
    root = Path(music_dir).resolve()
    path = (root / row['file_path']).resolve()
    if path.is_relative_to(root) and path.is_file():
        return {'id': row['id'], 'path': str(path), 'mtime': path.stat().st_mtime_ns}
    return None


def _copy_artifact(source, target):
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, prefix='.incoming-', delete=False) as output:
        path = Path(output.name)
        try:
            with source.open('rb') as audio:
                shutil.copyfileobj(audio, output, 1024 * 1024)
            output.close()
            path.replace(target)
        finally:
            path.unlink(missing_ok=True)


def _album_tracks(conn, album_id):
    return conn.execute('''SELECT id,title,disc_number,track_number,album_track_position,
        file_path,file_size,file_mtime_ns,added_by_user_id FROM tracks WHERE album_id=? ORDER BY id''',
                        (album_id,)).fetchall()


def _album_revision(tracks):
    return hashlib.sha256(json.dumps([tuple(track) for track in tracks]).encode()).hexdigest()


def _can_replace_album(user, tracks):
    return user.get('role') == 'admin' or all(track['added_by_user_id'] == user['id'] for track in tracks)


def _latest_replacement(conn, album_id):
    row = conn.execute('SELECT token FROM telegram_album_replacements WHERE album_id=? ORDER BY rowid DESC LIMIT 1',
                       (album_id,)).fetchone()
    return row['token'] if row else None


def existing_album(sources, user):
    for source in sources:
        meta, song = source.get('metadata') or {}, source.get('song') or {}
        title = meta.get('album') or source.get('album') or song.get('album_name')
        if title:
            break
    else:
        return None
    artist = meta.get('album_artist') or source.get('album_artist') or song.get('album_artist')
    with closing(get_connection()) as conn, conn:
        conn.execute('BEGIN')
        album = conn.execute('SELECT id,title,album_artist FROM albums WHERE title_normalized=? AND album_artist_normalized=?',
                             (normalize_text(title), normalize_text(artist))).fetchone()
        if not album:
            return None
        tracks = _album_tracks(conn, album['id'])
        if not tracks:
            return None
        return {**dict(album), 'revision': _album_revision(tracks), 'count': len(tracks),
                'can_replace': _can_replace_album(user, tracks), 'last_replacement': _latest_replacement(conn, album['id'])}


def _matching_album_track(tracks, source, position, *, title=None, disc=None, number=None):
    meta, song = source.get('metadata') or {}, source.get('song') or {}
    title = title or meta.get('title') or song.get('name') or source.get('music_title') or source.get('title')
    if not normalize_text(title) or source['type'] == 'unavailable':
        return None
    matches = [track for track in tracks if normalize_text(track['title']) == normalize_text(title)]
    if len(matches) == 1 and not source.get('repeated_album_title'):
        return matches[0]
    def tag(value):
        return normalize_text(value).partition('/')[0].lstrip('0')
    disc = tag(disc or meta.get('disc_number') or source.get('disc')) or '1'
    number = tag(number or meta.get('track_number') or source.get('track') or song.get('track_number'))
    for track in matches:
        if number and tag(track['track_number']) == number and (tag(track['disc_number']) or '1') == disc:
            return track
    return next((track for track in matches if track['album_track_position'] == position), None)


def existing_album_tracks(album_id, sources):
    with closing(get_connection()) as conn:
        tracks = _album_tracks(conn, album_id)
    result = {}
    for position, source in enumerate(sources, 1):
        match = _matching_album_track(tracks, source, position)
        if match:
            result[position] = match['id']
            tracks.remove(match)
    return result


class AlbumUpdateConflict(ValueError):
    pass


def replace_album(user, album, entries, music_dir):
    album_id = album['id']
    with closing(get_connection()) as conn, conn:
        conn.execute('BEGIN IMMEDIATE')
        receipt = conn.execute('SELECT track_ids FROM telegram_album_replacements WHERE token=?',
                               (album['token'],)).fetchone()
        if receipt:
            return json.loads(receipt['track_ids'])
        tracks = _album_tracks(conn, album_id)
        if (not tracks or _album_revision(tracks) != album['revision'] or not _can_replace_album(user, tracks)
                or _latest_replacement(conn, album_id) != album.get('last_replacement')):
            raise AlbumUpdateConflict('Альбом изменился или больше недоступен для замены. Отправьте альбом ещё раз.')
        remaining = list(tracks)
        track_ids = []
        created_paths = []
        try:
            for position, source, artifact in entries:
                match = _matching_album_track(remaining, source, position)
                if match:
                    remaining.remove(match)
                track_id, _ = publish(user['id'], source, artifact, music_dir, position=position, album=True,
                                      selected_album_id=album_id, album_update='replace',
                                      replacement_track_id=match['id'] if match else None,
                                      conn=conn, created_paths=created_paths, album_update_token=album['token'])
                track_ids.append(track_id)
            if len(set(track_ids)) != len(entries):
                raise ValueError('Позиции новой версии альбома совпадают')
            if remaining:
                conn.executemany('INSERT OR IGNORE INTO telegram_album_detachments VALUES (?,?)',
                                 [(track['id'], album_id) for track in remaining])
                conn.executemany('UPDATE tracks SET album_id=NULL,album_track_position=NULL WHERE id=?',
                                 [(track['id'],) for track in remaining])
                conn.executemany("""UPDATE artist_credit_state SET recovery_album_id=NULL
                    WHERE entity_type='track' AND entity_id=?""", [(track['id'],) for track in remaining])
            conn.execute('DELETE FROM album_track_order WHERE album_id=?', (album_id,))
            conn.execute('INSERT INTO telegram_album_replacements VALUES (?,?,?)',
                         (album['token'], album_id, json.dumps(track_ids)))
            bump_catalog_version(conn)
            conn.commit()
        except Exception:
            for path in created_paths:
                path.unlink(missing_ok=True)
            raise
        return track_ids


def publish(owner_id, source, artifact, music_dir, *, position, playlist_id=None, album=False,
            selected_album_id=None, album_update=None, replacement_track_id=None,
            album_update_token=None, conn=None, created_paths=None):
    audio = Path(artifact['path'])
    checksum = artifact['sha256']
    source_key = source.get('key') or f'file:{checksum}'
    evidence = {**(artifact.get('evidence') or {})}
    candidate = evidence.get('candidate')
    if evidence.get('selection') == 'user-replacement':
        source_key = f'manual:{source_key}:{checksum}'
    song = source.get('song') or {}
    root = Path(music_dir).resolve()
    metadata = read_audio_metadata(str(audio))
    imported_cover = None
    if artifact.get('cover') and not metadata.has_cover and not source.get('cover'):
        try:
            imported_cover = clean_cover_bytes(Path(artifact['cover']).read_bytes())
        except (OSError, ValueError):
            pass
    if metadata.duration <= 0:
        raise ValueError('Аудиодорожка повреждена')
    metadata.title = song.get('name') or artifact.get('title') or source.get('title') or metadata.title
    metadata.artist = song.get('artist') or source.get('artist') or artifact.get('artist') or metadata.artist
    metadata.album = source.get('album') or song.get('album_name') or metadata.album or artifact.get('album') or ''
    metadata.album_artist = source.get('album_artist') or song.get('album_artist') or metadata.album_artist
    metadata.year = metadata.year or source.get('year') or (song.get('date') or '')[:4] or None
    metadata.genre = metadata.genre or song.get('genre')
    metadata.genre = metadata.genre or (source.get('enrichment') or {}).get('genre')
    metadata.lyrics = metadata.lyrics or artifact.get('lyrics')
    if source.get('disc'):
        metadata.disc_number = str(source['disc'])
    if source.get('track') or song.get('track_number'):
        metadata.track_number = str(source.get('track') or song['track_number'])
    for field in ('title', 'artist', 'album', 'album_artist', 'year', 'genre', 'disc_number', 'track_number'):
        if value := source.get('metadata', {}).get(field):
            setattr(metadata, field, value)
    if candidate and candidate.get('title'):
        metadata.title = candidate['title']
    album_artist = metadata.album_artist or ('' if album else metadata.artist)
    artist_source = CreditSource('provider', song['artists']) if song.get('artists') else None
    owns_transaction = conn is None
    with (closing(get_connection()) if owns_transaction else nullcontext(conn)) as conn, (conn if owns_transaction else nullcontext()):
        if owns_transaction:
            conn.execute('BEGIN IMMEDIATE')
        if album_update:
            if not conn.execute('SELECT 1 FROM albums WHERE id=?', (selected_album_id,)).fetchone():
                raise AlbumUpdateConflict('Альбом больше недоступен. Отправьте альбом ещё раз.')
            if album_update == 'append':
                if _latest_replacement(conn, selected_album_id) != album_update_token:
                    raise AlbumUpdateConflict('Альбом был заменён. Отправьте его ещё раз.')
                match = _matching_album_track(_album_tracks(conn, selected_album_id), source, position,
                                              title=metadata.title, disc=metadata.disc_number, number=metadata.track_number)
                if match:
                    return match['id'], selected_album_id
            source_key = f'{source_key}:album:{selected_album_id}:{position}'
        recovery_album = None
        if album and candidate and not album_update:
            recovery_album = selected_album_id or resolve_import_album(
                '', metadata.album, album_artist, year=metadata.year, conn=conn,
            )
            source_key = f'{source_key}:album:{recovery_album}:{position}'
        prior = conn.execute("""SELECT i.sha256,t.id,t.file_path,t.album_id FROM telegram_track_imports i
            JOIN tracks t ON t.id=i.track_id WHERE i.source=?""", (source_key,)).fetchone()
        if album_update:
            prior = conn.execute('''SELECT id,file_path,album_id,
                CASE WHEN instr(file_path, ?) > 0 THEN ? END AS sha256 FROM tracks
                WHERE id=? AND album_id=?''',
                                 (f'/{checksum}', checksum, replacement_track_id, selected_album_id)).fetchone()
        if prior is None and not album_update and not (album and candidate):
            prior = conn.execute("""SELECT i.sha256,t.id,t.file_path,t.album_id FROM telegram_track_imports i
                JOIN tracks t ON t.id=i.track_id WHERE i.sha256=? ORDER BY t.id LIMIT 1""", (checksum,)).fetchone()
        if prior is None and not album_update and (reuse := artifact.get('reuse')):
            existing = conn.execute('SELECT id,file_path,album_id FROM tracks WHERE id=?',
                                    (reuse['id'],)).fetchone()
            if (not existing or (root / existing['file_path']).resolve() != audio
                    or audio.stat().st_mtime_ns != reuse['mtime']):
                raise ValueError('Локальный FLAC изменился после сверки')
            prior = {**dict(existing), 'sha256': checksum}
        if prior and prior['sha256'] == checksum and (root / prior['file_path']).is_file():
            track_id, rel_path = prior['id'], prior['file_path']
            target = root / rel_path
            album_id = prior['album_id']
        else:
            expected_album = (selected_album_id if album_update else recovery_album) or resolve_import_album(
                prior['id'] if prior else '', metadata.album, album_artist, year=metadata.year, conn=conn,
            )
            if prior is None and album and song and expected_album and not candidate and not album_update:
                same = conn.execute("""SELECT t.id,t.file_path,t.album_id FROM tracks t
                    WHERE t.album_id=? AND t.title=? COLLATE NOCASE AND t.artist=? COLLATE NOCASE
                    AND (t.album_track_position=? OR
                        (t.album_track_position IS NULL AND CAST(t.track_number AS INTEGER)=?
                         AND COALESCE(CAST(t.disc_number AS INTEGER),1)=1))""",
                                    (expected_album, metadata.title, metadata.artist, position, position)).fetchall()
                if len(same) == 1 and Path(same[0]['file_path']).suffix.lower() != '.flac':
                    prior = same[0]
            # Catalog tracks have one album membership. A manually chosen album
            # variant must not move the same bytes out of an existing release.
            placement = ''
            if album_update or (album and candidate):
                identity = f'{source_key}:{album_update_token}' if album_update == 'replace' else source_key
                placement = '-' + hashlib.sha256(identity.encode()).hexdigest()[:20]
            rel_path = f'telegram/{checksum[:2]}/{checksum}{placement}{audio.suffix.lower()}'
            target = (root / rel_path).resolve()
            if not target.is_relative_to(root):
                raise ValueError('Недопустимый путь публикации')
            if prior:
                track_id = prior['id']
                if prior['file_path'] != rel_path:
                    delivery.reserve_retirement(conn, track_id, unmanaged=True)
                    conn.execute('INSERT OR REPLACE INTO retired_import_paths VALUES (?,?)',
                                 (prior['file_path'], track_id))
                conn.execute('DELETE FROM retired_import_paths WHERE rel_path=? AND track_id=?',
                             (rel_path, track_id))
                conn.execute('UPDATE track_path_claims SET rel_path=? WHERE track_id=?', (rel_path, track_id))
            else:
                track_id = claim_track_identity(conn, rel_path, 'import', str(uuid.uuid4()))
            if not track_id:
                raise ValueError('Не удалось выделить запись каталога')
            if not target.is_file():
                _copy_artifact(audio, target)
                if created_paths is not None:
                    created_paths.append(target)
            album_id = expected_album
        # A user file may already have been published with another placement.
        # Preserve that placement for plain playlist uses and standalone downloads.
        if not prior or album or source['type'] == 'file' or 'sha256' not in prior.keys() or prior['sha256'] != checksum:
            file_stat = target.stat()
            metadata.file_size, metadata.file_mtime_ns = file_stat.st_size, file_stat.st_mtime_ns
            existing = db.get_track(track_id, conn=conn) if prior else None
            if existing:
                for field in ('genre', 'lyrics', 'comment', 'album_artist', 'year', 'disc_number', 'track_number'):
                    if not getattr(metadata, field):
                        setattr(metadata, field, existing[field])
            db.add_or_update_track(track_id, rel_path, metadata.title, album_id, metadata.artist,
                                   lyrics=metadata.lyrics, added_by_user_id=owner_id, duration=metadata.duration,
                                   artist_source=artist_source, conn=conn)
            if album_update == 'replace':
                metadata.disc_number = str(source.get('disc') or '1')
                metadata.track_number = str(source.get('track') or song.get('track_number') or position)
            db.update_track_metadata_from_audio(track_id, metadata, album_id=album_id,
                                                preserve_empty_genre=True, cover_version_inc=True,
                                                album_track_position=position if album else None,
                                                artist_source=artist_source, conn=conn)
            replaced = bool(prior and prior['file_path'] != rel_path)
            if replaced:
                conn.execute("""UPDATE tracks SET loudness_status='pending',normalization_gain_db=NULL,
                    loudness_lufs=NULL,true_peak_db=NULL,loudness_error=NULL,loudness_retry_count=0,
                    auto_genres=NULL,auto_genre_status=NULL,auto_genre_sync_pending=0 WHERE id=?""", (track_id,))
            if not existing or replaced:
                revision = f'{file_stat.st_size}:{file_stat.st_mtime_ns}'
                conn.execute("""INSERT INTO telegram_import_analysis VALUES (?,?,?)
                    ON CONFLICT(track_id) DO UPDATE SET revision=excluded.revision,
                    refresh=MAX(telegram_import_analysis.refresh,excluded.refresh)""",
                             (track_id, revision, int(replaced)))
        if album_update:
            conn.execute('DELETE FROM telegram_album_detachments WHERE track_id=? AND album_id=?', (track_id, album_id))
        if source['type'] == 'vk':
            previous = conn.execute('SELECT evidence FROM telegram_track_imports WHERE source=? AND sha256=?',
                                    (source_key, checksum)).fetchone()
            if previous and (provider := json.loads(previous['evidence']).get('catalog_metadata')):
                evidence['catalog_metadata'] = provider
                imported_cover = None
        if evidence.get('audio_match'):
            if song.get('preview_url'):
                evidence['reference'] = {'preview_url': song['preview_url'], 'duration': song['duration']}
            if evidence.get('reference'):
                conn.execute('UPDATE tracks SET audio_review_blocked=0 WHERE id=?', (track_id,))
        conn.execute("""INSERT INTO telegram_track_imports(source,track_id,sha256,evidence) VALUES (?,?,?,?)
            ON CONFLICT(source) DO UPDATE SET track_id=excluded.track_id,sha256=excluded.sha256,
            evidence=excluded.evidence""",
                     (source_key, track_id, checksum, json.dumps(evidence, ensure_ascii=False)))
        if imported_cover:
            store_track_cover(conn, track_id, *imported_cover)
        if album_id and source.get('cover'):
            try:
                cover, mime = clean_cover_bytes(Path(source['cover']).read_bytes())
            except (OSError, ValueError):
                pass
            else:
                conn.execute('INSERT OR REPLACE INTO telegram_album_covers VALUES (?,?,?)', (album_id, cover, mime))
        if playlist_id is not None:
            slot = str(source.get('slot') or position)
            conn.execute("""UPDATE telegram_playlist_positions SET track_id=? WHERE playlist_id=? AND slot=?""",
                         (track_id, playlist_id, slot))
            conn.execute("""INSERT OR IGNORE INTO playlist_tracks(playlist_id,track_id,position,import_slot)
                SELECT playlist_id,track_id,display_position,slot FROM telegram_playlist_positions
                WHERE playlist_id=? AND slot=? AND removed=0""", (playlist_id, slot))
        return track_id, album_id

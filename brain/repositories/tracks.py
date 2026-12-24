"""Track records: CRUD, search, lyrics columns, audio-derived metadata, mutation journal."""
from contextlib import closing, contextmanager
import os
import json
from typing import Optional, List, Dict, Any

from repositories import albums
from repositories.base import (
    get_connection,
    read_connection,
    sqlite_batches,
    TRACK_SUMMARY_COLUMNS,
    bump_catalog_version,
)
from repositories.artist_credits import (
    CreditSource, artist_id_for_name, normalize_artist_name, ingest_artist_credits,
    legacy_artist_source, audio_artist_source, hydrate_track_credits, hydrate_album_credits,
    get_credit_states, forget_artist_credits,
)


def has_tracks() -> bool:
    with closing(get_connection()) as conn:
        return conn.execute("SELECT 1 FROM tracks LIMIT 1").fetchone() is not None


def get_all_tracks():
    """Full catalog with lyrics and validated credit sources."""
    with closing(get_connection()) as conn:
        rows = conn.execute("""
            SELECT t.*, a.title AS album
            FROM tracks t
            LEFT JOIN albums a ON a.id = t.album_id
            ORDER BY t.title
        """)
        return hydrate_track_credits(rows, conn=conn)

def get_tracks_page(limit: int = 50, offset: int = 0) -> List[Dict[str, Any]]:
    """Страница каталога для списковых эндпоинтов: без lyrics, LIMIT в SQL."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album
            FROM tracks t
            LEFT JOIN albums a ON a.id = t.album_id
            ORDER BY t.title
            LIMIT ? OFFSET ?
        """, (limit, offset))
        tracks = hydrate_track_credits(cursor.fetchall(), conn=conn, read_only=True)
    return tracks

def get_tracks_by_ids(track_ids, *, conn=None) -> Dict[str, Dict[str, Any]]:
    """Bounded batch lookup, including effective credit metadata."""
    ids = list(dict.fromkeys(str(value) for value in (track_ids or []) if value))
    if not ids:
        return {}
    own = conn is None
    conn = get_connection() if own else conn
    try:
        rows = []
        for offset in range(0, len(ids), 400):
            chunk = ids[offset:offset+400]
            binds = ','.join('?' for _ in chunk)
            rows.extend(conn.execute(f"""SELECT {TRACK_SUMMARY_COLUMNS},a.title AS album
                FROM tracks t LEFT JOIN albums a ON a.id=t.album_id WHERE t.id IN ({binds})""", chunk))
        return {row['id']: row for row in hydrate_track_credits(rows, conn=conn, read_only=True)}
    finally:
        if own:
            conn.close()


def get_catalog_tracks() -> List[Dict[str, Any]]:
    """Весь каталог без lyrics: для жанровых подборок (одна выгрузка на запрос)."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album
            FROM tracks t
            LEFT JOIN albums a ON a.id = t.album_id
            ORDER BY t.title
        """)
        tracks = hydrate_track_credits(cursor.fetchall(), conn=conn, read_only=True)
    return tracks


def get_genre_catalog_rows():
    """The mix revision depends on raw genre values in catalog order, including title ties."""
    with closing(get_connection()) as conn:
        return [dict(row) for row in conn.execute("""
            SELECT id, genre, auto_genres FROM tracks
            WHERE audio_review_blocked = 0 ORDER BY title, rowid
        """)]


def get_genre_mix_candidates(track_ids):
    """Randomized ranking uses albums and, on credit lookup failure, ordered artist names."""
    candidates = {}
    if not track_ids:
        return candidates
    with read_connection() as conn:
        for batch in sqlite_batches(track_ids):
            binds = ",".join("?" for _ in batch)
            rows = conn.execute(f"""
                SELECT t.id, t.genre, t.auto_genres, a.title AS album,
                       ar.id AS artist_id, ar.name AS artist_name
                FROM tracks t
                LEFT JOIN albums a ON a.id = t.album_id
                LEFT JOIN track_artists ta ON ta.track_id = t.id
                LEFT JOIN artists ar ON ar.id = ta.artist_id
                WHERE t.id IN ({binds}) AND t.audio_review_blocked = 0
                ORDER BY t.id, ta.position
            """, batch)
            for row in rows:
                key = row["id"]
                if key not in candidates:
                    candidates[key] = {
                        "id": key, "genre": row["genre"], "auto_genres": row["auto_genres"],
                        "album": row["album"], "artists": [],
                    }
                if row["artist_id"] is not None:
                    candidates[key]["artists"].append({"id": row["artist_id"], "name": row["artist_name"]})
    return candidates


def _embedding_rows(conn, query, track_ids):
    # Until DELETE recovery verifies the original inode, another recording
    # may occupy the path that is still attached to this ID.
    query += " WHERE NOT EXISTS (SELECT 1 FROM track_deletion_files WHERE track_id=tracks.id)"
    if track_ids is None:
        return conn.execute(f"{query} ORDER BY rowid").fetchall()
    rows = []
    for batch in sqlite_batches(track_ids):
        binds = ",".join("?" for _ in batch)
        rows.extend(conn.execute(f"{query} AND id IN ({binds})", batch))
    return rows


def get_embedding_candidates(conn, track_ids=None):
    """Read the catalog in its original order, or recheck one write batch."""
    return _embedding_rows(conn, "SELECT id, file_path, file_size, file_mtime_ns FROM tracks", track_ids)


def get_worker_track_files():
    """Keep the local worker's title order and close SQLite before SFTP calls."""
    with closing(get_connection()) as conn:
        return conn.execute("""
            SELECT id, file_path, file_size, file_mtime_ns
            FROM tracks WHERE NOT EXISTS (SELECT 1 FROM track_deletion_files WHERE track_id=tracks.id)
            ORDER BY title, rowid
        """).fetchall()


def get_tracks_for_embedding_reconcile(
    track_ids: Optional[List[str]] = None, *, conn=None, include_lyrics: bool = False,
) -> List[Dict[str, Any]]:
    """Данные для ML-очереди с полными loudness-полями.

    TRACK_SUMMARY_COLUMNS не содержит loudness_analysis_version/file_size/mtime,
    которые нужны для проверки актуальности готового результата. Только локальный
    worker передаёт тексты песен для недостающих записей.
    """
    query = f"""
        SELECT id, album_id, file_path, title, artist, duration, genre,
               file_size, file_mtime_ns, audio_review_blocked,
               loudness_status, loudness_lufs, true_peak_db, normalization_gain_db,
               loudness_analysis_version, loudness_file_size, loudness_file_mtime_ns,
               loudness_error, loudness_retry_count
               {', lyrics' if include_lyrics else ''}
        FROM tracks
    """
    with read_connection(conn) as conn:
        return hydrate_track_credits(_embedding_rows(conn, query, track_ids), conn=conn)


def get_track_artist_map() -> Dict[str, Optional[str]]:
    """Маппинг id -> artist для резолвера артистов (вместо полной выгрузки каталога)."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT id, artist FROM tracks")
        mapping = {row["id"]: row["artist"] for row in cursor.fetchall()}
    return mapping

def get_track(track_id, *, conn=None):
    own = conn is None
    conn = get_connection() if own else conn
    try:
        row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
        return dict(row) if row else None
    finally:
        if own:
            conn.close()


def get_delivery_track(track_id, *, conn):
    """Read the path and review status in the caller's access-check snapshot."""
    row = conn.execute(
        "SELECT id, file_path, audio_review_blocked FROM tracks WHERE id = ?",
        (track_id,),
    ).fetchone()
    return dict(row) if row else None


def get_track_cover_identity(track_id, *, conn=None):
    """Read just the ETag inputs and fallback locations, excluding lyrics."""
    with read_connection(conn) as conn:
        row = conn.execute(
            """SELECT id, file_path, album_id, cover_version, file_mtime_ns
               FROM tracks WHERE id = ?""",
            (track_id,),
        ).fetchone()
        return dict(row) if row else None


def get_existing_track_ids(track_ids: list[str]) -> set[str]:
    """Read only the IDs already present in the catalog."""
    ids = list(dict.fromkeys(track_ids))
    if not ids:
        return set()
    existing = set()
    with closing(get_connection()) as conn:
        for batch in sqlite_batches(ids):
            binds = ",".join("?" for _ in batch)
            existing.update(row[0] for row in conn.execute(
                f"SELECT id FROM tracks WHERE id IN ({binds})", batch,
            ))
    return existing


def delete_track(track_id, *, conn=None) -> bool:
    """
    Удаляет трек и его журнал мутаций одной транзакцией.
    Зависимые строки (playlist_tracks, favorites, history, dislikes,
    wave_feedback, track_stats) уходят по FK-каскаду (foreign_keys=ON).
    Возвращает True, если трек существовал.
    """
    if conn is None:
        from repositories.delivery import transaction
        with transaction() as tx:
            return delete_track(track_id, conn=tx)
    cursor = conn.cursor()
    from repositories.share_entities import tombstone
    from repositories.delivery import reserve_retirement
    reserve_retirement(conn, track_id, deleting=True)
    tombstone(conn, 'track', track_id)
    forget_artist_credits(conn, 'track', track_id)
    cursor.execute("DELETE FROM tracks WHERE id = ?", (track_id,))
    deleted = cursor.rowcount > 0
    cursor.execute("DELETE FROM track_mutation_journal WHERE track_id = ?", (track_id,))
    if deleted:
        bump_catalog_version(conn)
    return deleted


def fold_search_text(value):
    return normalize_artist_name(value).casefold()


_TITLE_PRIORITY_SQL = """
    CASE WHEN folded = :term THEN 0
         WHEN instr(folded, :term) = 1 THEN 1
         WHEN instr(folded, :term) > 0 THEN 2
         ELSE 3 END
"""


def _search_track_page(conn, term, limit, offset):
    # Materialize only the search keys so SQLite folds each title once for
    # filtering and ranking. Match releases and credited artists once per entity.
    rows = conn.execute(f"""
        WITH titles AS MATERIALIZED (
            SELECT rowid AS rid, id, album_id, search_fold(title) AS folded
            FROM tracks
        ), page AS (
            SELECT rid, id, folded, {_TITLE_PRIORITY_SQL} AS priority
            FROM titles
            WHERE instr(folded, :term) > 0
               OR album_id IN (SELECT id FROM albums WHERE instr(search_fold(title), :term) > 0)
               OR id IN (
                   SELECT track_id FROM track_artists WHERE artist_id IN (
                       SELECT id FROM artists WHERE instr(search_fold(name), :term) > 0
                   )
               )
            ORDER BY priority, folded, id
            LIMIT :limit OFFSET :offset
        )
        SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album_title
        FROM page p JOIN tracks t ON t.rowid = p.rid
        LEFT JOIN albums a ON t.album_id = a.id
        ORDER BY p.priority, p.folded, p.id
    """, {"term": term, "limit": limit, "offset": offset})
    return hydrate_track_credits(rows.fetchall(), conn=conn, read_only=True)


def search_tracks(query, limit=30, offset=0):
    with closing(get_connection()) as conn:
        conn.create_function('search_fold', 1, fold_search_text, deterministic=True)
        return _search_track_page(conn, fold_search_text(query), limit, offset)


def search_collection_tracks(user_id: int, query: str, limit: int, offset: int):
    """Search the saved albums and playlists shown in this user's library."""
    conn = get_connection()
    try:
        conn.create_function("lower_utf", 1, lambda value: (value or "").casefold(), deterministic=True)
        rows = conn.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album
            FROM tracks t LEFT JOIN albums a ON a.id = t.album_id
            WHERE t.id IN (
                SELECT member.id FROM user_saved_albums s
                JOIN tracks member ON member.album_id = s.album_id WHERE s.user_id = :user_id
                UNION ALL
                SELECT pt.track_id FROM playlists p JOIN playlist_tracks pt ON pt.playlist_id = p.id
                WHERE p.user_id = :user_id OR p.is_public = 1
            ) AND (
                instr(lower_utf(t.title), :term) > 0 OR EXISTS (
                    SELECT 1 FROM track_artists ta JOIN artists ar ON ar.id = ta.artist_id
                    WHERE ta.track_id = t.id AND instr(lower_utf(ar.name), :term) > 0
                )
            )
            ORDER BY lower_utf(t.title) = :term DESC, lower_utf(t.title), t.id
            LIMIT :limit OFFSET :offset
        """, {"user_id": user_id, "term": query.casefold(), "limit": limit, "offset": offset})
        return hydrate_track_credits(rows.fetchall(), conn=conn, read_only=True)
    finally:
        conn.close()


def search_all(query, limit=30):
    params = {"term": fold_search_text(query), "limit": limit}
    with closing(get_connection()) as conn:
        conn.create_function('search_fold', 1, fold_search_text, deterministic=True)
        tracks = _search_track_page(conn, params["term"], limit, 0)
        album_rows = conn.execute(f"""
            WITH titles AS MATERIALIZED (
                SELECT id, search_fold(title) AS folded FROM albums
            ), page AS (
                SELECT id, folded, {_TITLE_PRIORITY_SQL} AS priority
                FROM titles
                WHERE instr(folded, :term) > 0 OR id IN (
                    SELECT album_id FROM album_artists WHERE artist_id IN (
                        SELECT id FROM artists WHERE instr(search_fold(name), :term) > 0
                    )
                )
                ORDER BY priority, folded, id LIMIT :limit
            )
            SELECT a.id, a.title, a.album_artist, a.year,
                   (SELECT COUNT(*) FROM tracks t WHERE t.album_id = a.id) AS track_count,
                   ({albums.REPRESENTATIVE_TRACK_SQL}) AS cover_track_id
            FROM page p JOIN albums a ON a.id = p.id
            ORDER BY p.priority, p.folded, p.id
        """, params)
        albums_rows = hydrate_album_credits(album_rows.fetchall(), conn=conn, read_only=True)
        # Artist membership uses the normalized name, but ranking uses the display name.
        artist_rows = conn.execute("""
            WITH matches AS MATERIALIZED (
                SELECT ar.id, ar.name, search_fold(ar.name) AS folded
                FROM artists ar
                WHERE instr(search_fold(ar.normalized_name), :term) > 0
                  AND (EXISTS (
                      SELECT 1 FROM track_artists ta JOIN tracks t ON t.id = ta.track_id
                      WHERE ta.artist_id = ar.id
                  ) OR EXISTS (
                      SELECT 1 FROM album_artists aa WHERE aa.artist_id = ar.id
                        AND EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = aa.album_id)
                  ))
            ), page AS (
                SELECT id, name, folded, folded = :term AS exact,
                       instr(folded, :term) = 1 AS prefix
                FROM matches
                ORDER BY exact DESC, prefix DESC, folded, name, id LIMIT :limit
            )
            SELECT ar.id, ar.id AS artist_id, ar.name,
                   (SELECT COUNT(*) FROM track_artists ta JOIN tracks t ON t.id = ta.track_id
                    WHERE ta.artist_id = ar.id) AS track_count,
                   (SELECT COUNT(*) FROM album_artists aa WHERE aa.artist_id = ar.id
                      AND EXISTS (SELECT 1 FROM tracks t WHERE t.album_id = aa.album_id)) AS album_count,
                   (SELECT version FROM artist_artwork WHERE artist_id = ar.id AND has_artwork) AS artwork_version,
                   (SELECT MIN(ta.track_id) FROM track_artists ta JOIN tracks t ON t.id = ta.track_id
                    WHERE ta.artist_id = ar.id) AS cover_track_id
            FROM page ar
            ORDER BY ar.exact DESC, ar.prefix DESC, ar.folded, ar.name, ar.id
        """, params)
        artists = [dict(row) for row in artist_rows]
    return {'tracks': tracks, 'albums': albums_rows, 'artists': artists}


def _clean_genre(genre: Optional[str]) -> Optional[str]:
    """Жанр из файла для сканера: пустые и заглушки ('Unknown') считаются отсутствием жанра."""
    if genre is None:
        return None
    cleaned = str(genre).strip()
    if not cleaned or cleaned.lower() == "unknown":
        return None
    return cleaned

def _track_fingerprint(conn, track_id):
    row = conn.execute('SELECT * FROM tracks WHERE id=?', (track_id,)).fetchone()
    return (tuple(row) if row else None, get_credit_states('track', [track_id], conn=conn).get(str(track_id)))


def _recovery_album(conn, track_id, proposed_album_id):
    """Recover the original release if a lost row's source identity is unchanged."""
    existing = conn.execute('SELECT album_id FROM tracks WHERE id=?', (track_id,)).fetchone()
    if existing:
        return proposed_album_id if proposed_album_id is not None else existing[0]
    state = conn.execute("SELECT recovery_album_id FROM artist_credit_state WHERE entity_type='track' AND entity_id=?", (str(track_id),)).fetchone()
    if not state or state[0] is None:
        return proposed_album_id
    old = conn.execute('SELECT title_normalized,album_artist_normalized FROM albums WHERE id=?', (state[0],)).fetchone()
    new = conn.execute('SELECT title_normalized,album_artist_normalized FROM albums WHERE id=?', (proposed_album_id,)).fetchone() if proposed_album_id is not None else None
    return state[0] if old and (new is None or tuple(old) == tuple(new)) else proposed_album_id


def add_or_update_track(
    track_id,
    file_path,
    title,
    album_id,
    artist,
    lyrics=None,
    added_by_user_id=1,
    cover_color=None,
    duration=None,
    genre=None,
    file_size=None,
    file_mtime_ns=None,
    track_number=None,
    disc_number=None,
    album_track_position=None,
    *, artist_source: CreditSource | None = None, conn=None,
):
    genre_value = _clean_genre(genre)
    own = conn is None
    conn = get_connection() if own else conn
    try:
        if own:
            conn.execute('BEGIN IMMEDIATE')
        from repositories.share_entities import claim_track_identity, IdentityNotClaimed
        if claim_track_identity(conn, file_path, 'recovery', track_id) != str(track_id):
            raise IdentityNotClaimed('identity_not_claimed')
        before = _track_fingerprint(conn, track_id)
        album_id = _recovery_album(conn, track_id, album_id)
        cursor = conn.cursor()
        cursor.execute("SELECT id FROM tracks WHERE id = ?", (track_id,))
        if cursor.fetchone():
            # Пустой/Unknown жанр из файла не затирает существующее непустое значение.
            cursor.execute("""
                UPDATE tracks
                SET file_path = ?, title = ?, album_id = ?, artist = ?, lyrics = ?,
                    genre = COALESCE(?, genre),
                    cover_color = COALESCE(?, cover_color), duration = COALESCE(?, duration),
                    file_size = COALESCE(?, file_size),
                    file_mtime_ns = COALESCE(?, file_mtime_ns),
                    track_number = COALESCE(?, track_number),
                    disc_number = COALESCE(?, disc_number),
                    album_track_position = COALESCE(?, album_track_position)
                WHERE id = ?
            """, (file_path, title, album_id, artist, lyrics, genre_value, cover_color, duration, file_size, file_mtime_ns, track_number, disc_number, album_track_position, track_id))
        else:
            cursor.execute("""
                INSERT INTO tracks (id, file_path, title, album_id, artist, lyrics, added_by_user_id, cover_color, duration, genre, file_size, file_mtime_ns, track_number, disc_number, album_track_position)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, (track_id, file_path, title, album_id, artist, lyrics, added_by_user_id, cover_color, duration, genre_value, file_size, file_mtime_ns, track_number, disc_number, album_track_position))
        from repositories.delivery import enqueue
        enqueue(track_id, conn=conn)
        ingest_artist_credits(conn, 'track', track_id, artist_source if artist_source is not None else legacy_artist_source(artist))
        conn.execute("UPDATE artist_credit_state SET recovery_album_id=(SELECT album_id FROM tracks WHERE id=?) WHERE entity_type='track' AND entity_id=?", (track_id, str(track_id)))
        if _track_fingerprint(conn, track_id) != before:
            bump_catalog_version(conn)
        if own:
            conn.commit()
    except Exception:
        if own:
            conn.rollback()
        raise
    finally:
        if own:
            conn.close()

def update_track_cover_color(track_id, cover_color):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE tracks SET cover_color = ? WHERE id = ?", (cover_color, track_id))
        bump_catalog_version(conn)
        conn.commit()

def update_track_lyrics(track_id, lyrics, lyrics_source=None, lyrics_status=None):
    """Обновляет текст трека. Не входит в TRACK_SUMMARY_COLUMNS — версию каталога не двигает."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        if lyrics_source or lyrics_status:
            cursor.execute(
                "UPDATE tracks SET lyrics = ?, lyrics_source = COALESCE(?, lyrics_source), lyrics_status = COALESCE(?, lyrics_status) WHERE id = ?",
                (lyrics, lyrics_source, lyrics_status, track_id)
            )
        else:
            cursor.execute("UPDATE tracks SET lyrics = ? WHERE id = ?", (lyrics, track_id))
        conn.commit()

def get_lyrics_snapshot(track_id: str, *, conn=None):
    """Inputs to a lyrics lookup, including concurrent edits and word imports."""
    with read_connection(conn) as conn:
        row = conn.execute("""
            SELECT t.id, t.rowid AS track_row, t.file_path, t.file_size, t.file_mtime_ns,
                   t.title, t.artist, t.album_id, t.duration, t.lyrics, t.lyrics_source,
                   t.lyrics_status, t.lyrics_language, t.reference_search_status,
                   v.content_version, v.fingerprint,
                   w.revision AS word_revision, w.is_active AS word_active,
                   w.audio_sha256 AS word_hash, w.file_path AS word_file_path,
                   w.file_size AS word_size, w.file_mtime_ns AS word_mtime_ns
            FROM tracks t
            LEFT JOIN delivery_versions v ON v.track_id = t.id
            LEFT JOIN track_word_lyrics w ON w.track_id = t.id
            WHERE t.id = ?
        """, (track_id,)).fetchone()
        return dict(row) if row else None


def update_track_lyrics_data(
    track_id: str,
    lyrics: Optional[str] = None,
    lyrics_source: Optional[str] = None,
    lyrics_status: Optional[str] = None,
    lyrics_language: Optional[str] = None,
    reference_search_status: Optional[str] = None,
    *,
    expected_snapshot=None,
    observed_stat=None,
):
    fields = {
        "lyrics": lyrics, "lyrics_source": lyrics_source, "lyrics_status": lyrics_status,
        "lyrics_language": lyrics_language, "reference_search_status": reference_search_status,
    }
    changes = {name: value for name, value in fields.items() if value is not None}
    if not changes:
        return
    with closing(get_connection()) as conn, conn:
        if expected_snapshot is not None:
            # Compare and write under the same lock, never while waiting on a provider.
            conn.execute("BEGIN IMMEDIATE")
            current = get_lyrics_snapshot(track_id, conn=conn)
            if (current and observed_stat and expected_snapshot["fingerprint"] is None
                    and current["fingerprint"] is not None):
                # The hash worker may finish preparing this same file during
                # a network request. Verify against the original full stat.
                from repositories.delivery import ready_version
                if ready_version(track_id, observed_stat, conn=conn):
                    expected_snapshot = {
                        **expected_snapshot, "fingerprint": current["fingerprint"],
                        "content_version": current["content_version"],
                    }
            if current != expected_snapshot:
                return False
            if all(current[name] == value for name, value in changes.items()):
                return True
        assignments = ", ".join(f"{name} = ?" for name in changes)
        conn.execute(f"UPDATE tracks SET {assignments} WHERE id = ?", (*changes.values(), track_id))
        if expected_snapshot is not None:
            return True

def set_track_synced_reference(
    track_id: str,
    synced_lrc: str,
    lyrics_source: str = "lrclib_synced_lrc",
    lyrics_status: str = "line_synced",
    reference_search_status: str = "found"
):
    """
    Atomically updates reference lyrics to synced LRC, sets source and status,
    and marks reference_search_status.
    """
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE tracks
            SET lyrics = ?,
                lyrics_source = ?,
                lyrics_status = ?,
                reference_search_status = ?
            WHERE id = ?
        """, (synced_lrc, lyrics_source, lyrics_status, reference_search_status, track_id))
        conn.commit()

def set_track_reference_search_status(track_id: str, search_status: str):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE tracks SET reference_search_status = ? WHERE id = ?", (search_status, track_id))
        conn.commit()

def update_track_metadata(track_id, title, artist, album_id, lyrics, *, artist_source: CreditSource | None = None):
    conn = get_connection()
    try:
        conn.execute('BEGIN IMMEDIATE')
        before = _track_fingerprint(conn, track_id)
        album_id = _recovery_album(conn, track_id, album_id)
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE tracks
            SET title = ?, artist = ?, album_id = ?, lyrics = ?
            WHERE id = ?
        """, (title, artist, album_id, lyrics, track_id))
        ingest_artist_credits(conn, 'track', track_id, artist_source if artist_source is not None else legacy_artist_source(artist))
        conn.execute("UPDATE artist_credit_state SET recovery_album_id=(SELECT album_id FROM tracks WHERE id=?) WHERE entity_type='track' AND entity_id=?", (track_id, str(track_id)))
        if _track_fingerprint(conn, track_id) != before:
            bump_catalog_version(conn)
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()

UNCHANGED = object()


def update_track_metadata_from_audio(track_id: str, meta, album_id: Optional[int] = None, lyrics: Optional[str] = None, cover_version_inc: bool = False, preserve_empty_genre: bool = False, album_track_position: Any = UNCHANGED, *, artist_source: CreditSource | None = None, album_artist_source: CreditSource | None = None, clear_import_cover: bool = False, conn=None):
    """
    Обновляет запись трека в SQLite фактическими данными, прочитанными из файла на диске.

    preserve_empty_genre=True — режим сканера: пустой/Unknown жанр из файла
    не затирает существующее непустое значение в БД. По умолчанию False —
    ручные PATCH/resync-потоки, где файл является источником истины.
    """
    own = conn is None
    conn = get_connection() if own else conn
    try:
        if own:
            conn.execute('BEGIN IMMEDIATE')
        before = _track_fingerprint(conn, track_id)
        album_id = _recovery_album(conn, track_id, album_id)
        cursor = conn.cursor()
        if clear_import_cover:
            cursor.execute('DELETE FROM telegram_track_covers WHERE track_id=?', (track_id,))

        # Если lyrics не передан явно, берем из метаданных
        lyr = lyrics if lyrics is not None else meta.lyrics

        genre_value = _clean_genre(meta.genre) if preserve_empty_genre else meta.genre
        genre_sql = "genre = COALESCE(?, genre)" if preserve_empty_genre else "genre = ?"

        cover_inc_sql = ", cover_version = COALESCE(cover_version, 0) + 1" if cover_version_inc else ""

        if album_track_position is UNCHANGED:
            pos_sql = "album_track_position = album_track_position"
            pos_params = []
        else:
            pos_sql = "album_track_position = ?"
            pos_params = [album_track_position]

        cursor.execute(f"""
            UPDATE tracks
            SET title = ?,
                artist = ?,
                album_id = COALESCE(?, album_id),
                album_artist = ?,
                year = ?,
                {genre_sql},
                track_number = ?,
                disc_number = ?,
                comment = ?,
                lyrics = ?,
                duration = COALESCE(?, duration),
                bitrate = ?,
                sample_rate = ?,
                channels = ?,
                format = ?,
                file_size = ?,
                file_mtime_ns = ?,
                {pos_sql}
                {cover_inc_sql}
            WHERE id = ?
        """, (
            meta.title,
            meta.artist,
            album_id,
            meta.album_artist,
            meta.year,
            genre_value,
            meta.track_number,
            meta.disc_number,
            meta.comment,
            lyr,
            meta.duration if meta.duration > 0 else None,
            meta.bitrate,
            meta.sample_rate,
            meta.channels,
            meta.format,
            meta.file_size,
            meta.file_mtime_ns,
            *pos_params,
            track_id
        ))
        ingest_artist_credits(conn, 'track', track_id, artist_source if artist_source is not None else audio_artist_source(meta))
        conn.execute("UPDATE artist_credit_state SET recovery_album_id=(SELECT album_id FROM tracks WHERE id=?) WHERE entity_type='track' AND entity_id=?", (track_id, str(track_id)))
        linked_album = conn.execute('SELECT album_id FROM tracks WHERE id=?', (track_id,)).fetchone()
        if linked_album and linked_album[0] is not None:
            source = album_artist_source if album_artist_source is not None else audio_artist_source(meta, album=True)
            album_before = get_credit_states('album', [linked_album[0]], conn=conn)
            ingest_artist_credits(conn, 'album', linked_album[0], source)
            album_changed = album_before != get_credit_states('album', [linked_album[0]], conn=conn)
        else:
            album_changed = False
        if _track_fingerprint(conn, track_id) != before or album_changed:
            bump_catalog_version(conn)
        if own:
            conn.commit()
    except Exception:
        if own:
            conn.rollback()
        raise
    finally:
        if own:
            conn.close()


# --- Журнал мутаций (Mutation Journal) ---

def log_mutation_journal(track_id: str, status: str, old_size: Optional[int] = None, old_mtime_ns: Optional[int] = None) -> int:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO track_mutation_journal (track_id, status, old_size, old_mtime_ns)
            VALUES (?, ?, ?, ?)
        """, (track_id, status, old_size, old_mtime_ns))
        journal_id = cursor.lastrowid
        conn.commit()
    return journal_id

def update_mutation_journal(journal_id: int, status: str):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE track_mutation_journal SET status = ? WHERE id = ?", (status, journal_id))
        conn.commit()

def get_uncommitted_mutations() -> List[Dict[str, Any]]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT * FROM track_mutation_journal
            WHERE status IN ('prepared','replaced','failed')
            ORDER BY created_at ASC
        """)
        rows = cursor.fetchall()
    return [dict(r) for r in rows]


def update_track_auto_genres(
    track_id: str,
    auto_genres: Optional[List[Dict[str, Any]]],
    model_name: Optional[str] = None,
    updated_at: Optional[str] = None,
    sync_pending: bool = False,
) -> None:
    """Сохраняет автоматически определенные жанры в формате JSON и название модели.

    Ручной genre не изменяется.
    """
    serialized = json.dumps(auto_genres, ensure_ascii=False) if auto_genres is not None else None
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        status = "classified"
        if updated_at:
            cursor.execute("""
                UPDATE tracks
                SET auto_genres = ?,
                    auto_genre_model = ?,
                    auto_genre_updated_at = ?,
                    auto_genre_status = ?,
                    auto_genre_sync_pending = ?
                WHERE id = ?
            """, (serialized, model_name, updated_at, status, int(sync_pending), str(track_id)))
        else:
            cursor.execute("""
                UPDATE tracks
                SET auto_genres = ?,
                    auto_genre_model = ?,
                    auto_genre_updated_at = CURRENT_TIMESTAMP,
                    auto_genre_status = ?,
                    auto_genre_sync_pending = ?
                WHERE id = ?
            """, (serialized, model_name, status, int(sync_pending), str(track_id)))
        bump_catalog_version(conn)
        conn.commit()


def tracks_missing_auto_genres(after_id: str, limit: int, *, empty_model=None):
    """Page by ID so filling earlier gaps cannot skip the next batch."""
    with closing(get_connection()) as conn:
        return conn.execute("""
            SELECT id, file_path, file_size, file_mtime_ns, auto_genres, auto_genre_updated_at
            FROM tracks
            WHERE id > ? AND auto_genre_sync_pending = 0
              AND ((? IS NULL AND auto_genres IS NULL)
                   OR (auto_genre_model = ? AND auto_genres = '[]' AND auto_genre_status = 'classified'))
              AND audio_review_blocked = 0 AND file_size > 0 AND file_mtime_ns > 0
            ORDER BY id LIMIT ?
        """, (after_id, empty_model, empty_model, limit)).fetchall()


def fill_missing_auto_genres(results) -> int:
    """Only apply results while the same recording still needs classification."""
    with closing(get_connection()) as conn, conn:
        changed = conn.executemany("""
            UPDATE tracks SET auto_genres = :auto_genres, auto_genre_model = :auto_genre_model,
                auto_genre_updated_at = :auto_genre_updated_at, auto_genre_status = 'classified'
            WHERE id = :id AND file_path = :file_path
              AND file_size = :file_size AND file_mtime_ns = :file_mtime_ns
              AND auto_genre_sync_pending = 0 AND audio_review_blocked = 0
              AND auto_genres IS :previous_genres AND auto_genre_updated_at IS :previous_updated_at
              AND (auto_genres IS NULL OR
                   (auto_genres = '[]' AND auto_genre_status = 'classified' AND auto_genre_model = :auto_genre_model))
        """, results).rowcount
        if changed:
            bump_catalog_version(conn)
        return changed


def get_pending_auto_genre_syncs() -> List[Dict[str, Any]]:
    """Возвращает auto-жанры, которые не удалось доставить в Qdrant."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT id, auto_genres, auto_genre_model, auto_genre_updated_at
            FROM tracks
            WHERE auto_genre_sync_pending = 1
              AND auto_genre_status = 'classified'
        """)
        rows = [dict(row) for row in cursor.fetchall()]
    return rows


def mark_auto_genre_sync_complete(track_id: str) -> None:
    """Помечает auto-жанры как доставленные в Qdrant."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(
            "UPDATE tracks SET auto_genre_sync_pending = 0 WHERE id = ?",
            (str(track_id),),
        )
        conn.commit()


def mark_auto_genre_failed(track_id: str) -> None:
    """Помечает классификацию неуспешной и удаляет устаревший результат."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE tracks
            SET auto_genres = NULL,
                auto_genre_model = NULL,
                auto_genre_status = 'failed',
                auto_genre_sync_pending = 0,
                auto_genre_updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        """, (str(track_id),))
        bump_catalog_version(conn)
        conn.commit()


def reset_failed_auto_genres() -> int:
    """Возвращает failed-классификации в очередь backfill."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE tracks SET auto_genre_status = NULL WHERE auto_genre_status = 'failed'")
        count = cursor.rowcount
        conn.commit()
    return count


# --- Нормализация громкости (Loudness Normalization: EBU R128) ---

def get_loudness_tracks(track_ids, *, conn) -> dict[str, dict]:
    """Only the file identity and analysis state needed to deliver a page."""
    tracks = {}
    for batch in sqlite_batches(list(dict.fromkeys(track_ids))):
        binds = ",".join("?" for _ in batch)
        rows = conn.execute(f"""
            SELECT id, file_path, file_size, file_mtime_ns, loudness_status,
                   loudness_lufs, true_peak_db, normalization_gain_db,
                   loudness_analysis_version, loudness_file_size, loudness_file_mtime_ns
            FROM tracks WHERE id IN ({binds})
              AND NOT EXISTS (SELECT 1 FROM track_deletion_files WHERE track_id=tracks.id)
        """, batch)
        tracks.update((row["id"], dict(row)) for row in rows)
    return tracks


def update_track_loudness(
    track_id: str,
    loudness_lufs: Optional[float],
    true_peak_db: Optional[float],
    normalization_gain_db: Optional[float],
    status: str = "analyzed",
    analysis_version: Optional[str] = None,
    file_size: Optional[int] = None,
    file_mtime_ns: Optional[int] = None,
    *,
    catalog_mtime_ns: Optional[int] = None,
    conn=None,
) -> None:
    """Сохраняет результаты анализа громкости трека в SQLite."""
    if conn is None:
        with closing(get_connection()) as owned, owned:
            return update_track_loudness(
                track_id, loudness_lufs, true_peak_db, normalization_gain_db,
                status, analysis_version, file_size, file_mtime_ns, catalog_mtime_ns=catalog_mtime_ns, conn=owned,
            )
    conn.execute("""
        UPDATE tracks
        SET loudness_lufs = ?,
            true_peak_db = ?,
            normalization_gain_db = ?,
            loudness_status = ?,
            loudness_analyzed_at = CURRENT_TIMESTAMP,
            loudness_analysis_version = ?,
            loudness_file_size = COALESCE(?, loudness_file_size),
            loudness_file_mtime_ns = COALESCE(?, loudness_file_mtime_ns),
            file_size = COALESCE(?, file_size),
            file_mtime_ns = COALESCE(?, file_mtime_ns),
            loudness_error = NULL,
            loudness_retry_count = 0
        WHERE id = ?
    """, (
        loudness_lufs,
        true_peak_db,
        normalization_gain_db,
        status,
        analysis_version,
        file_size,
        file_mtime_ns,
        file_size,
        file_mtime_ns if catalog_mtime_ns is None else catalog_mtime_ns,
        str(track_id),
    ))
    bump_catalog_version(conn)


def set_track_loudness_status(track_id: str, status: str, error: Optional[str] = None) -> None:
    """Обновляет статус обработки громкости (например: 'processing', 'failed')."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        if status == "failed":
            cursor.execute("""
                UPDATE tracks
                SET loudness_status = ?,
                    normalization_gain_db = NULL,
                    loudness_analyzed_at = CURRENT_TIMESTAMP,
                    loudness_error = ?,
                    loudness_retry_count = COALESCE(loudness_retry_count, 0) + 1
                WHERE id = ?
            """, (status, error, str(track_id)))
        else:
            cursor.execute("""
                UPDATE tracks
                SET loudness_status = ?,
                    loudness_error = NULL
                WHERE id = ?
            """, (status, str(track_id)))
        bump_catalog_version(conn)
        conn.commit()


def reset_track_loudness_pending(
    track_id: str,
    file_size: Optional[int] = None,
    file_mtime_ns: Optional[int] = None,
    *,
    expected_track=None,
) -> None:
    """After a remote write, don't reset a replacement or a newer analysis."""
    with closing(get_connection()) as conn, conn:
        if expected_track is not None:
            conn.execute("BEGIN IMMEDIATE")
            current = get_loudness_tracks([track_id], conn=conn).get(track_id)
            if current is None or any(expected_track[key] != value for key, value in current.items()):
                return
        conn.execute("""
            UPDATE tracks
            SET loudness_status = 'pending',
                loudness_lufs = NULL,
                true_peak_db = NULL,
                loudness_analyzed_at = NULL,
                normalization_gain_db = NULL,
                loudness_file_size = COALESCE(?, loudness_file_size),
                loudness_file_mtime_ns = COALESCE(?, loudness_file_mtime_ns),
                file_size = COALESCE(?, file_size),
                file_mtime_ns = COALESCE(?, file_mtime_ns),
                loudness_error = NULL,
                loudness_retry_count = 0
            WHERE id = ?
        """, (file_size, file_mtime_ns, file_size, file_mtime_ns, str(track_id)))
        bump_catalog_version(conn)


def reset_failed_loudness() -> int:
    """Возвращает failed-треки в статус pending для повторного анализа."""
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE tracks
            SET loudness_status = 'pending',
                loudness_error = NULL,
                loudness_retry_count = 0
            WHERE loudness_status = 'failed'
        """)
        count = cursor.rowcount
        if count:
            bump_catalog_version(conn)
        conn.commit()
    return count


# =========================================================================
# Word Lyrics Storage & Verification (Migration 014 / Contract v1)
# =========================================================================

def get_track_word_lyrics(track_id: str, verify_file_stat: bool = True) -> Optional[Dict[str, Any]]:
    """
    Retrieves verified wordLyrics payload for a track.

    If verify_file_stat is True, checks audio file signature (size + mtime_ns).
    If audio file was altered or missing, returns None to avoid showing misaligned timings.
    """
    import json
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT payload_json, audio_sha256, file_path, file_size, file_mtime_ns, is_active
            FROM track_word_lyrics
            WHERE track_id = ?
        """, (str(track_id),))
        row = cursor.fetchone()

    if not row or not row["is_active"]:
        return None

    if verify_file_stat:
        file_path = row["file_path"]
        current = get_track(track_id)
        if not current:
            return None
        current_path = current.get("file_path") or ""
        if not os.path.isabs(current_path) or not os.path.isfile(current_path):
            from services.media_locations import resolve_existing_file_path
            current_path = resolve_existing_file_path(current_path)
        if not current_path or os.path.realpath(current_path) != os.path.realpath(file_path):
            return None
        target_path = current_path
        if not os.path.isabs(target_path) or not os.path.exists(target_path):
            from services.media_locations import resolve_existing_file_path
            resolved = resolve_existing_file_path(file_path)
            if resolved:
                target_path = resolved

        if not os.path.exists(target_path):
            return None

        try:
            st = os.stat(target_path)
            if st.st_size != row["file_size"] or st.st_mtime_ns != row["file_mtime_ns"]:
                # File signature changed; stat check fails
                return None
        except OSError:
            return None

    try:
        from services.word_lyrics_validator import validate_word_lyrics_payload
        payload = json.loads(row["payload_json"])
        valid, error = validate_word_lyrics_payload(
            payload, expected_track_id=str(track_id), expected_audio_sha256=row["audio_sha256"])
        if not valid:
            import logging
            logging.getLogger(__name__).warning("Invalid word lyrics for %s: %s", track_id, error)
            return None
        return payload
    except Exception:
        return None


def get_track_word_lyrics_record(track_id: str, conn=None) -> Optional[Dict[str, Any]]:
    """Retrieves full database row for track_word_lyrics including provenance."""
    own = conn is None
    conn = get_connection() if own else conn
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT track_id, schema_version, revision, payload_json, provenance_json,
                   audio_sha256, file_path, file_size, file_mtime_ns, imported_at, is_active
            FROM track_word_lyrics
            WHERE track_id = ?
        """, (str(track_id),))
        row = cursor.fetchone()
        return dict(row) if row else None
    finally:
        if own:
            conn.close()


@contextmanager
def _word_lyrics_transaction(conn):
    """Only commit and close connections opened by the lyrics repository."""
    if conn is not None:
        yield conn
        return
    with closing(get_connection()) as owned:
        yield owned
        owned.commit()


def upsert_track_word_lyrics(
    track_id: str,
    payload_json: str,
    revision: str,
    audio_sha256: str,
    file_path: str,
    file_size: int,
    file_mtime_ns: int,
    provenance_json: Optional[str] = None,
    schema_version: int = 1,
    is_active: int = 1,
    conn=None,
) -> None:
    """Inserts or atomically replaces word lyrics snapshot for track_id."""
    with _word_lyrics_transaction(conn) as conn:
        conn.execute("""
            INSERT INTO track_word_lyrics (
                track_id, schema_version, revision, payload_json, provenance_json,
                audio_sha256, file_path, file_size, file_mtime_ns, imported_at, is_active
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, ?)
            ON CONFLICT(track_id) DO UPDATE SET
                schema_version = excluded.schema_version,
                revision = excluded.revision,
                payload_json = excluded.payload_json,
                provenance_json = excluded.provenance_json,
                audio_sha256 = excluded.audio_sha256,
                file_path = excluded.file_path,
                file_size = excluded.file_size,
                file_mtime_ns = excluded.file_mtime_ns,
                imported_at = CURRENT_TIMESTAMP,
                is_active = excluded.is_active
        """, (
            str(track_id),
            schema_version,
            revision,
            payload_json,
            provenance_json,
            audio_sha256,
            file_path,
            file_size,
            file_mtime_ns,
            is_active,
        ))


def delete_track_word_lyrics(track_id: str, conn=None) -> bool:
    """Deletes word lyrics snapshot for track_id."""
    with _word_lyrics_transaction(conn) as conn:
        cursor = conn.execute("DELETE FROM track_word_lyrics WHERE track_id = ?", (str(track_id),))
        return cursor.rowcount > 0


def set_track_word_lyrics_active(track_id: str, is_active: bool, conn=None) -> bool:
    """Enables or disables word lyrics snapshot for track_id."""
    with _word_lyrics_transaction(conn) as conn:
        cursor = conn.execute("""
            UPDATE track_word_lyrics
            SET is_active = ?
            WHERE track_id = ?
        """, (1 if is_active else 0, str(track_id)))
        return cursor.rowcount > 0

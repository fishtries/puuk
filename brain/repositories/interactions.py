"""User-track interactions: favorites, listening history, dislikes."""
import sqlite3
from collections.abc import Iterable
from contextlib import closing

from repositories.base import get_connection, read_connection, sqlite_batches, TRACK_SUMMARY_COLUMNS
from repositories.artist_credits import hydrate_track_credits


# --- Избранное (Favorites) ---

def add_favorite(user_id: int, track_id: str, *, provenance: str = 'manual') -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        try:
            cursor.execute("INSERT INTO user_favorites (user_id, track_id, provenance) VALUES (?, ?, ?)", (user_id, track_id, provenance))
            conn.commit()
            return True
        except sqlite3.IntegrityError:
            if provenance == 'manual':
                cursor.execute("UPDATE user_favorites SET provenance='manual' WHERE user_id=? AND track_id=? AND provenance='import'", (user_id,track_id))
                conn.commit()
            return False

def remove_favorite(user_id: int, track_id: str) -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM user_favorites WHERE user_id = ? AND track_id = ?", (user_id, track_id))
        affected = cursor.rowcount > 0
        conn.commit()
    return affected

def is_favorite(user_id: int, track_id: str) -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT 1 FROM user_favorites WHERE user_id = ? AND track_id = ?", (user_id, track_id))
        row = cursor.fetchone()
    return row is not None


def get_favorite_ids_for_tracks(user_id: int, track_ids: Iterable[str], *, conn=None) -> set[str]:
    """Visible likes for just the requested tracks, including likes before a taste reset."""
    ids = list(dict.fromkeys(track_ids))
    if not ids:
        return set()
    favorites = set()
    with read_connection(conn) as db:
        for batch in sqlite_batches(ids):
            binds = ",".join("?" for _ in batch)
            favorites.update(row[0] for row in db.execute(
                f"SELECT track_id FROM user_favorites WHERE user_id = ? AND track_id IN ({binds})",
                (user_id, *batch),
            ))
    return favorites


def get_user_favorites(user_id: int) -> list[dict]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album, uf.added_at as favorited_at
            FROM tracks t
            JOIN user_favorites uf ON t.id = uf.track_id
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE uf.user_id = ?
            ORDER BY uf.added_at DESC
        """, (user_id,))
        return hydrate_track_credits(cursor.fetchall(), conn=conn, read_only=True)

def get_favorite_track_ids(user_id: int, *, for_taste: bool = False) -> set[str]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        condition = " AND before_taste_reset=0" if for_taste else ""
        cursor.execute("SELECT track_id FROM user_favorites WHERE user_id = ?" + condition, (user_id,))
        return {row["track_id"] for row in cursor.fetchall()}

def get_favorites_fingerprint(user_id: int) -> str:
    """
    Дешёвый отпечаток лайков пользователя для валидации кэша /api/tracks:
    (число лайков, max(added_at, id)) — детерминирован без загрузки всех id.
    """
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT COUNT(*) AS cnt,
                   COALESCE(MAX(added_at), '') AS max_added,
                   COALESCE(MAX(rowid), 0) AS max_rowid
            FROM user_favorites WHERE user_id = ?
        """, (user_id,))
        row = cursor.fetchone()
    return f"{row['cnt']}-{row['max_added']}-{row['max_rowid']}"

def set_track_rating(user_id: int, track_id: str, rating: str, operation_id: str) -> bool:
    """Apply an explicit rating once. Keep receipts even when a track is deleted."""
    if rating not in {'like', 'dislike', 'neutral'}:
        raise ValueError('invalid rating')
    key = (user_id, track_id)
    conn = get_connection()
    try:
        with conn:
            conn.execute('BEGIN IMMEDIATE')
            old = conn.execute(
                'SELECT track_id, rating FROM user_rating_operations WHERE user_id=? AND operation_id=?',
                (user_id, operation_id),
            ).fetchone()
            if old:
                if tuple(old) != (track_id, rating):
                    raise ValueError('operation_id already used for a different rating')
                return False
            if conn.execute('SELECT 1 FROM tracks WHERE id=?', (track_id,)).fetchone() is None:
                raise LookupError(track_id)

            if rating == 'like':
                conn.execute("""INSERT INTO user_favorites(user_id,track_id,provenance)
                    VALUES (?,?,'manual') ON CONFLICT(user_id,track_id) DO UPDATE
                    SET provenance='manual' WHERE user_favorites.provenance='import'""", key)
            else:
                conn.execute('DELETE FROM user_favorites WHERE user_id=? AND track_id=?', key)
            if rating == 'dislike':
                conn.execute("""INSERT INTO user_dislikes(user_id,track_id) VALUES (?,?)
                    ON CONFLICT(user_id,track_id) DO NOTHING""", key)
            else:
                conn.execute('DELETE FROM user_dislikes WHERE user_id=? AND track_id=?', key)
            conn.execute('INSERT INTO user_rating_operations VALUES (?,?,?,?)',
                         (user_id, operation_id, track_id, rating))
        return True
    finally:
        conn.close()


# --- История (History) ---

def add_history(user_id: int, track_id: str, *, playback_id=None, occurred_at=None, context=None):
    conn = get_connection()
    try:
        with conn:
            if playback_id is None:
                conn.execute("INSERT INTO user_history (user_id, track_id) VALUES (?, ?)", (user_id, track_id))
                return
            conn.execute('BEGIN IMMEDIATE')
            old = conn.execute("""SELECT track_id, played_at, context FROM user_history
                WHERE user_id=? AND playback_id=?""", (user_id, playback_id)).fetchone()
            if old:
                if tuple(old) != (track_id, occurred_at, context):
                    raise ValueError('playback_id already used for a different history event')
                return
            feedback = conn.execute("""SELECT track_id, occurred_at, context FROM user_wave_feedback
                WHERE user_id=? AND playback_id=?""", (user_id, playback_id)).fetchone()
            if feedback and tuple(feedback) != (track_id, occurred_at, context):
                raise ValueError('playback_id already used for a different play')
            conn.execute("""INSERT INTO user_history(user_id,track_id,playback_id,played_at,context,received_at)
                VALUES (?,?,?,?,?,CURRENT_TIMESTAMP)""", (user_id, track_id, playback_id, occurred_at, context))
    finally:
        conn.close()


def set_history_visibility(user_id: int, history_id: int, visible: bool) -> bool:
    conn = get_connection()
    try:
        with conn:
            return conn.execute(
                "UPDATE user_history SET hidden=? WHERE user_id=? AND id=?",
                (int(not visible), user_id, history_id),
            ).rowcount == 1
    finally:
        conn.close()


def get_user_history(user_id: int, limit: int = 50) -> list[dict]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album, uh.played_at, uh.id AS history_id
            FROM user_history uh
            JOIN tracks t ON t.id = uh.track_id
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE uh.user_id = ? AND uh.hidden = 0
              AND uh.id = (
                  SELECT uh2.id
                  FROM user_history uh2
                  WHERE uh2.hidden = 0 AND uh2.user_id = uh.user_id AND uh2.track_id = uh.track_id
                  ORDER BY julianday(uh2.played_at) DESC, uh2.id DESC LIMIT 1
              )
            ORDER BY julianday(uh.played_at) DESC, uh.id DESC
            LIMIT ?
        """, (user_id, limit))
        return hydrate_track_credits(cursor.fetchall(), conn=conn, read_only=True)


def get_history_plays(user_id: int, limit: int, before_time: str | None, before_id: int | None):
    conn = get_connection()
    try:
        where = "uh.user_id = ? AND uh.hidden = 0"
        params = [user_id]
        if before_time is not None:
            # Let SQLite seek in idx_history_play_order. The strict pair still resolves ties.
            where += " AND julianday(uh.played_at) <= julianday(?)"
            where += " AND (julianday(uh.played_at), uh.id) < (julianday(?), ?)"
            params.extend([before_time, before_time, before_id])
        rows = conn.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album, uh.played_at, uh.id AS history_id
            FROM user_history uh
            JOIN tracks t ON t.id = uh.track_id
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE {where}
            ORDER BY julianday(uh.played_at) DESC, uh.id DESC
            LIMIT ?
        """, [*params, limit]).fetchall()
        return hydrate_track_credits(rows, conn=conn, read_only=True)
    finally:
        conn.close()

# --- Дизлайки (Dislikes) ---

def add_dislike(user_id: int, track_id: str) -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        try:
            cursor.execute("INSERT INTO user_dislikes (user_id, track_id) VALUES (?, ?)", (user_id, track_id))
            conn.commit()
            return True
        except sqlite3.IntegrityError:
            return False

def remove_dislike(user_id: int, track_id: str) -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM user_dislikes WHERE user_id = ? AND track_id = ?", (user_id, track_id))
        affected = cursor.rowcount > 0
        conn.commit()
    return affected

def get_user_dislike_ids(user_id: int) -> set[str]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT track_id FROM user_dislikes WHERE user_id = ?", (user_id,))
        return {row["track_id"] for row in cursor.fetchall()}


# --- Импорты из бота и архив («From the vault») ---

def _vault_artist_key(track: dict) -> str | None:
    artists = track.get("artists")
    if isinstance(artists, list):
        for credit in artists:
            if isinstance(credit, dict):
                if credit.get("id") is not None and str(credit["id"]).strip():
                    return f"id:{credit['id']}"
                name = str(credit.get("name") or "").strip().casefold()
                if name and name not in {"unknown", "unknown artist"}:
                    return f"name:{name}"
    artist = str(track.get("artist") or "").strip().casefold()
    if artist and artist not in {"unknown", "unknown artist"}:
        return f"name:{artist}"
    return None


def _diversify_vault_tracks(candidates: list[dict], limit: int) -> list[dict]:
    """Selects up to `limit` tracks preferring distinct adjacent artists (max 2 per artist)."""
    if limit <= 0 or not candidates:
        return []
    remaining = list(candidates)
    selected: list[dict] = []
    artist_counts: dict[str, int] = {}

    while remaining and len(selected) < limit:
        prev_artist = _vault_artist_key(selected[-1]) if selected else None
        under_cap = [
            item for item in remaining
            if (key := _vault_artist_key(item)) is None or artist_counts.get(key, 0) < 2
        ]
        pool = under_cap or remaining
        if prev_artist is not None:
            diff_artist = [item for item in pool if _vault_artist_key(item) != prev_artist]
            if diff_artist:
                pool = diff_artist
        chosen = pool[0]
        selected.append(chosen)
        key = _vault_artist_key(chosen)
        if key is not None:
            artist_counts[key] = artist_counts.get(key, 0) + 1
        remaining.remove(chosen)
    return selected


def get_user_bot_imports(
    user_id: int,
    *,
    role: str = "user",
    limit: int | None = None,
) -> tuple[list[dict], int]:
    """Returns tracks imported via the Telegram bot for `user_id` and their total count."""
    conn = get_connection()
    try:
        non_admin_clause = " OR t.added_by_user_id = ?" if role != "admin" else ""
        where_sql = f"""
            COALESCE(t.audio_review_blocked, 0) = 0
            AND (
                (t.added_by_user_id = ? AND EXISTS (
                    SELECT 1 FROM telegram_track_imports tti WHERE tti.track_id = t.id
                ))
                OR EXISTS (
                    SELECT 1 FROM user_favorites uf
                    WHERE uf.user_id = ? AND uf.track_id = t.id AND uf.provenance = 'import'
                )
                OR EXISTS (
                    SELECT 1 FROM telegram_playlist_imports tpi
                    JOIN playlist_tracks pt ON pt.playlist_id = tpi.playlist_id
                    WHERE tpi.user_id = ? AND pt.track_id = t.id
                )
                {non_admin_clause}
            )
        """
        params: list = [user_id, user_id, user_id]
        if role != "admin":
            params.append(user_id)

        total = conn.execute(
            f"SELECT COUNT(*) FROM tracks t WHERE {where_sql}",
            params,
        ).fetchone()[0]

        limit_sql = " LIMIT ?" if limit is not None else ""
        query_params = [*params, limit] if limit is not None else params
        rows = conn.execute(
            f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album
            FROM tracks t
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE {where_sql}
            ORDER BY
                COALESCE((SELECT MAX(tti2.rowid) FROM telegram_track_imports tti2 WHERE tti2.track_id = t.id), 0) DESC,
                COALESCE(t.file_mtime_ns, 0) DESC,
                t.rowid DESC
            {limit_sql}
            """,
            query_params,
        ).fetchall()
        return hydrate_track_credits(rows, conn=conn, read_only=True), int(total)
    finally:
        conn.close()


def get_user_vault_tracks(
    user_id: int,
    *,
    limit: int = 12,
    recent_exclude: int = 20,
    stale_days: int = 14,
) -> list[dict]:
    """Returns liked or previously played tracks that have not been played recently."""
    if limit <= 0:
        return []
    conn = get_connection()
    try:
        # Rank before excluding recent tracks. The same order must reach
        # diversification after the limited candidate set is joined to tracks.
        order = """is_stale DESC, is_fav DESC, play_order ASC, play_count DESC,
                   COALESCE(favorited_at, '') ASC, t.id ASC"""
        rows = conn.execute(
            f"""
            WITH play_stats AS MATERIALIZED (
                SELECT
                    track_id,
                    MAX(played_at) AS last_played_at,
                    MAX(julianday(played_at)) AS last_played_jd,
                    MAX(id) AS last_play_id,
                    COUNT(*) AS play_count
                FROM user_history
                WHERE user_id = ? AND hidden = 0
                GROUP BY track_id
            ),
            recent AS MATERIALIZED (
                SELECT track_id FROM play_stats
                ORDER BY last_played_jd DESC, last_play_id DESC
                LIMIT ?
            ),
            fav_stats AS (
                SELECT track_id, added_at AS favorited_at
                FROM user_favorites
                WHERE user_id = ?
            ),
            candidate_stats AS (
                SELECT ps.track_id, ps.last_played_at, ps.last_played_jd, ps.play_count,
                       fs.favorited_at, (fs.track_id IS NOT NULL) AS is_fav
                FROM play_stats ps
                LEFT JOIN fav_stats fs ON fs.track_id = ps.track_id
                UNION ALL
                SELECT track_id, NULL, NULL, 0, favorited_at, 1
                FROM fav_stats
                WHERE track_id NOT IN (SELECT track_id FROM play_stats)
            ),
            candidates AS (
                SELECT t.id,
                    c.last_played_at AS played_at,
                    c.favorited_at,
                    COALESCE(c.last_played_jd, 0) AS play_order,
                    c.play_count,
                    c.is_fav,
                    CASE
                        WHEN c.last_played_jd IS NULL OR (julianday('now') - c.last_played_jd) >= ?
                        THEN 1 ELSE 0
                    END AS is_stale
                FROM candidate_stats c
                JOIN tracks t ON t.id = c.track_id
                LEFT JOIN user_dislikes ud ON ud.user_id = ? AND ud.track_id = t.id
                WHERE ud.track_id IS NULL AND COALESCE(t.audio_review_blocked, 0) = 0
                ORDER BY {order}
                LIMIT (? + (SELECT COUNT(*) FROM recent))
            )
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album,
                c.played_at, c.favorited_at, c.play_count, c.is_fav, c.is_stale
            FROM candidates c
            JOIN tracks t ON t.id = c.id
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE c.id NOT IN (SELECT track_id FROM recent)
            ORDER BY {order}
            """,
            (user_id, max(0, recent_exclude), user_id, stale_days, user_id, max(limit * 4, 60)),
        ).fetchall()
        hydrated = hydrate_track_credits(rows, conn=conn, read_only=True)
        return _diversify_vault_tracks(hydrated, limit)
    finally:
        conn.close()

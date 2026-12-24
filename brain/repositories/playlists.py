"""Playlists and playlist-track links."""
import sqlite3
from contextlib import closing

from repositories.base import get_connection, TRACK_SUMMARY_COLUMNS
from repositories.artist_credits import hydrate_track_credits


def get_all_playlists(user_id: int = None):
    """
    Если user_id указан — возвращает личные плейлисты пользователя + публичные.
    Если user_id не указан — возвращает все плейлисты.
    Каждая запись дополнена track_count (число связей в playlist_tracks).
    """
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        if user_id is not None:
            cursor.execute("""
                SELECT p.*, (p.user_id = ? OR EXISTS (
                    SELECT 1 FROM user_saved_playlists s WHERE s.user_id = ? AND s.playlist_id = p.id
                )) AS is_saved, (
                    SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id
                ) AS track_count, (
                    SELECT pt.track_id FROM playlist_tracks pt WHERE pt.playlist_id = p.id
                    ORDER BY pt.position ASC, pt.id ASC LIMIT 1
                ) AS cover_track_id
                FROM playlists p
                WHERE p.user_id = ? OR p.is_public = 1
                ORDER BY p.created_at DESC
            """, (user_id, user_id, user_id))
        else:
            cursor.execute("""
                SELECT p.*, (
                    SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id
                ) AS track_count
                FROM playlists p
                ORDER BY p.created_at DESC
            """)
        return [dict(row) for row in cursor.fetchall()]

def create_playlist(name: str, user_id: int = 1, is_public: bool = False):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO playlists (name, user_id, is_public)
            VALUES (?, ?, ?)
        """, (name, user_id, 1 if is_public else 0))
        conn.commit()
        return cursor.lastrowid

def get_playlist(playlist_id: int):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""SELECT p.*, EXISTS(SELECT 1 FROM telegram_playlist_imports i
            WHERE i.playlist_id=p.id) AS is_imported FROM playlists p WHERE p.id=?""", (playlist_id,))
        row = cursor.fetchone()
    return dict(row) if row else None


def save_playlist_to_library(user_id: int, playlist_id: int):
    with closing(get_connection()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute("SELECT user_id, is_public FROM playlists WHERE id = ?", (playlist_id,)).fetchone()
        if not row or (row["user_id"] != user_id and not row["is_public"]):
            return False
        conn.execute(
            "INSERT OR IGNORE INTO user_saved_playlists (user_id, playlist_id) VALUES (?, ?)",
            (user_id, playlist_id),
        )
        return True

def get_playlist_tracks(playlist_id: int):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute(f"""
            SELECT {TRACK_SUMMARY_COLUMNS}, a.title AS album, pt.added_at, pt.id AS playlist_entry_id
            FROM tracks t
            JOIN playlist_tracks pt ON t.id = pt.track_id
            LEFT JOIN albums a ON a.id = t.album_id
            WHERE pt.playlist_id = ?
            ORDER BY pt.position ASC, pt.id ASC
        """, (playlist_id,))
        return hydrate_track_credits([dict(row) for row in cursor.fetchall()], conn=conn)

def add_track_to_playlist(playlist_id: int, track_id: str) -> bool:
    return add_playlist_entry(playlist_id, track_id) is not None


def add_playlist_entry(playlist_id: int, track_id: str) -> int | None:
    conn = get_connection()
    try:
        cursor = conn.cursor()
        conn.execute("BEGIN IMMEDIATE")
        removed = cursor.execute("""SELECT slot FROM telegram_playlist_positions
            WHERE playlist_id=? AND track_id=? AND removed=1 ORDER BY source_rank LIMIT 1""",
                                 (playlist_id, track_id)).fetchone()
        if cursor.execute("SELECT 1 FROM playlist_tracks WHERE playlist_id=? AND track_id=?",
                          (playlist_id, track_id)).fetchone() and not removed:
            return None
        # Новый трек всегда в конец: position = max+1 (пустой плейлист -> 0)
        cursor.execute(
            "SELECT COALESCE(MAX(position), -1) AS max_pos FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        )
        next_position = cursor.fetchone()["max_pos"] + 1
        cursor.execute(
            "INSERT INTO playlist_tracks (playlist_id, track_id, position, import_slot) VALUES (?, ?, ?, ?)",
            (playlist_id, track_id, next_position, removed[0] if removed else None),
        )
        entry_id = cursor.lastrowid
        if removed:
            cursor.execute("UPDATE telegram_playlist_positions SET removed=0 WHERE playlist_id=? AND slot=?",
                           (playlist_id, removed[0]))
        conn.commit()
        return entry_id
    except sqlite3.IntegrityError:
        conn.rollback()
        return None
    finally:
        conn.close()

def reorder_playlist_tracks(playlist_id: int, track_ids: list, *, by_entry=False) -> bool:
    """
    Полностью перезаписывает порядок треков плейлиста:
    position каждого трека = его индекс в track_ids.

    Возвращает False без изменения порядка, если:
      - плейлист с таким playlist_id не существует, либо
      - состав track_ids не совпадает с текущим составом плейлиста
        (дубликаты, неизвестные track_id или неполный список).
    Возвращает True, если порядок успешно записан (одна транзакция).
    """
    conn = get_connection()
    try:
        cursor = conn.cursor()
        conn.execute("BEGIN IMMEDIATE")
        cursor.execute("SELECT id FROM playlists WHERE id = ?", (playlist_id,))
        if cursor.fetchone() is None:
            return False
        key = "id" if by_entry else "track_id"
        rows = cursor.execute(f"SELECT {key} FROM playlist_tracks WHERE playlist_id=?",
                              (playlist_id,)).fetchall()
        if len(track_ids) != len(rows) or len(track_ids) != len(set(track_ids)) or set(track_ids) != {r[0] for r in rows}:
            return False
        cursor.executemany(
            f"UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND {key} = ?",
            [(index, playlist_id, track_id) for index, track_id in enumerate(track_ids)],
        )
        conn.commit()
        return True
    finally:
        conn.close()

def remove_track_from_playlist(playlist_id: int, track_id: str):
    conn = get_connection()
    try:
        with conn:
            removed = conn.execute("""DELETE FROM playlist_tracks WHERE playlist_id=? AND track_id=?
                RETURNING import_slot""", (playlist_id, track_id)).fetchall()
            _remember_removed_slots(conn, playlist_id, removed)
    finally:
        conn.close()


def remove_playlist_entry(playlist_id: int, entry_id: int):
    conn = get_connection()
    try:
        with conn:
            removed = conn.execute("""DELETE FROM playlist_tracks WHERE playlist_id=? AND id=?
                RETURNING import_slot""", (playlist_id, entry_id)).fetchall()
            _remember_removed_slots(conn, playlist_id, removed)
    finally:
        conn.close()


def _remember_removed_slots(conn, playlist_id, removed):
    conn.executemany("""UPDATE telegram_playlist_positions SET removed=1
        WHERE playlist_id=? AND slot=?""", [(playlist_id, row[0]) for row in removed if row[0]])

def delete_playlist(playlist_id: int):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))
        conn.commit()

def update_playlist(playlist_id: int, new_name: str, is_public: bool = None):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        if is_public is not None:
            cursor.execute("""
                UPDATE playlists
                SET name = ?, is_public = ?
                WHERE id = ?
            """, (new_name, 1 if is_public else 0, playlist_id))
        else:
            cursor.execute("UPDATE playlists SET name = ? WHERE id = ?", (new_name, playlist_id))
        conn.commit()

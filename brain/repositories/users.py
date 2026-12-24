"""User accounts and Telegram OTP auth codes."""
from contextlib import closing
from datetime import datetime, timezone

from repositories.base import get_connection


def create_user(username: str, password_hash: str = None, telegram_id: int = None, role: str = "user") -> int:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO users (username, password_hash, telegram_id, role)
            VALUES (?, ?, ?, ?)
        """, (username, password_hash, telegram_id, role))
        conn.commit()
        return cursor.lastrowid

def get_user_by_id(user_id: int, *, deadline=None, cancel=None, access_token_id=None) -> dict | None:
    conn = get_connection(deadline=deadline, cancel=cancel)
    try:
        if access_token_id is None:
            row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        else:
            # Keep account state and revocation in the same SQLite snapshot.
            row = conn.execute("""
                SELECT * FROM users WHERE id = ? AND NOT EXISTS (
                    SELECT 1 FROM revoked_access_tokens WHERE token_id = ?
                )
            """, (user_id, access_token_id)).fetchone()
        return dict(row) if row else None
    finally:
        conn.close()


def revoke_access_token(token_id: str, expires_at: int) -> None:
    conn = get_connection()
    try:
        with conn:
            conn.execute("DELETE FROM revoked_access_tokens WHERE expires_at <= unixepoch()")
            conn.execute("""
                INSERT INTO revoked_access_tokens (token_id, expires_at) VALUES (?, ?)
                ON CONFLICT(token_id) DO NOTHING
            """, (token_id, expires_at))
    finally:
        conn.close()


def get_user_by_username(username: str) -> dict | None:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE username = ?", (username,))
        row = cursor.fetchone()
    return dict(row) if row else None

def get_user_by_telegram_id(telegram_id: int) -> dict | None:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT * FROM users WHERE telegram_id = ?", (telegram_id,))
        row = cursor.fetchone()
    return dict(row) if row else None

def update_user_password(user_id: int, password_hash: str):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE users SET password_hash = ? WHERE id = ?", (password_hash, user_id))
        conn.commit()

def link_user_telegram(user_id: int, telegram_id: int):
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("UPDATE users SET telegram_id = ? WHERE id = ?", (telegram_id, user_id))
        conn.commit()

def list_users() -> list[dict]:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("SELECT id, username, telegram_id, role, created_at FROM users ORDER BY id ASC")
        return [dict(row) for row in cursor.fetchall()]

def delete_user(user_id: int) -> bool:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("DELETE FROM users WHERE id = ?", (user_id,))
        affected = cursor.rowcount > 0
        conn.commit()
    return affected

# --- Одноразовые коды авторизации (Telegram OTP) ---

def create_auth_code(user_id: int, code: str, expires_at: str) -> int:
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        cursor.execute("""
            INSERT INTO auth_codes (user_id, code, expires_at, used)
            VALUES (?, ?, ?, 0)
        """, (user_id, code, expires_at))
        conn.commit()
        return cursor.lastrowid

def verify_and_consume_auth_code(code: str) -> dict | None:
    """
    Проверяет 6-значный одноразовый код.
    Если валиден, не истек и не использован — помечает использованным и возвращает пользователя.
    """
    with closing(get_connection()) as conn:
        cursor = conn.cursor()
        now_iso = datetime.now(timezone.utc).isoformat()
        cursor.execute("""
            SELECT ac.id as code_id, ac.expires_at, ac.used, u.*
            FROM auth_codes ac
            JOIN users u ON ac.user_id = u.id
            WHERE ac.code = ? AND ac.used = 0
            ORDER BY ac.created_at DESC
            LIMIT 1
        """, (code,))
        row = cursor.fetchone()
        if not row:
            return None

        expires_at_str = row["expires_at"]
        if expires_at_str < now_iso:
            return None

        code_id = row["code_id"]
        cursor.execute("UPDATE auth_codes SET used = 1 WHERE id = ?", (code_id,))
        conn.commit()

        return {
            "id": row["id"],
            "username": row["username"],
            "telegram_id": row["telegram_id"],
            "role": row["role"],
            "created_at": row["created_at"]
        }

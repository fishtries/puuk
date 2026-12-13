import hashlib
import os
import logging
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Optional

import jwt
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import OAuth2PasswordBearer
from pydantic import BaseModel

try:
    import db
    from security import verify_password
except ImportError:
    from . import db
    from .security import verify_password

logger = logging.getLogger("puuk.auth")

# Настройки JWT
# Секрет задается только через окружение. Без него используется случайный
# временный секрет (никакого известного дефолта в коде): токены остаются
# недействительными после перезапуска, поэтому в production JWT_SECRET обязателен.
from config import JWT_SECRET, JWT_EXPIRATION_DAYS, MEDIA_TICKET_TTL_SECONDS
JWT_ALGORITHM = "HS256"
MEDIA_TICKET_SCOPE = "media"
LOGOUT_AUDIENCE = "puuk-logout"

# auto_error=False: обе зависимости (строгая и опциональная) сами решают,
# как обрабатывать запрос без токена
oauth2_scheme = OAuth2PasswordBearer(tokenUrl="/api/auth/login", auto_error=False)

# --- Pydantic модели ---

class LoginRequest(BaseModel):
    username: str
    password: str

class VerifyCodeRequest(BaseModel):
    code: str

class UserProfile(BaseModel):
    id: int
    username: str
    role: str
    telegram_id: Optional[int] = None
    is_authenticated: bool = True

class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "bearer"
    user: UserProfile

# --- Функции токенов ---

def create_access_token(user: dict, expires_delta: Optional[timedelta] = None) -> str:
    """Генерирует JWT токен с длительным сроком жизни (по умолчанию 30 дней)."""
    now = datetime.now(timezone.utc)
    expires = now + (expires_delta or timedelta(days=JWT_EXPIRATION_DAYS))
    
    payload = {
        "sub": str(user["id"]),
        "username": user["username"],
        "role": user.get("role", "user"),
        "jti": uuid.uuid4().hex,
        "iat": int(now.timestamp()),
        "exp": int(expires.timestamp())
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM)

def decode_access_token(token: str) -> Optional[dict]:
    """Расшифровывает и валидирует JWT токен."""
    try:
        payload = jwt.decode(token, JWT_SECRET, algorithms=[JWT_ALGORITHM])
        return payload
    except jwt.PyJWTError:
        return None


def create_media_ticket_with_expiry(user: dict, track_id: str) -> tuple[str, int]:
    """
    Подписанный media-тикет для стриминга конкретного трека (короткий TTL).
    Возвращает (тикет, expires_at): expires_at — unix-время истечения (совпадает
    с exp внутри JWT), чтобы клиенты могли кэшировать тикет до срока.
    """
    now = datetime.now(timezone.utc)
    expires = now + timedelta(seconds=MEDIA_TICKET_TTL_SECONDS)
    expires_at = int(expires.timestamp())
    payload = {
        "sub": str(user["id"]),
        "tid": track_id,
        "scope": MEDIA_TICKET_SCOPE,
        "jti": uuid.uuid4().hex,
        "iat": int(now.timestamp()),
        "exp": expires_at,
    }
    return jwt.encode(payload, JWT_SECRET, algorithm=JWT_ALGORITHM), expires_at


def create_media_ticket(user: dict, track_id: str) -> str:
    """Совместимая обёртка: подписанный media-тикет без expires_at."""
    ticket, _ = create_media_ticket_with_expiry(user, track_id)
    return ticket


def verify_media_ticket(token: str, track_id: str) -> Optional[dict]:
    """
    Возвращает пользователя, если media-тикет подписан, не истёк, имеет
    media-scope и выпущен именно для этого track_id. Иначе None.
    Обычный access-токен (без scope) тикетом служить не может.
    """
    payload = decode_access_token(token)
    if not payload or payload.get("scope") != MEDIA_TICKET_SCOPE:
        return None
    if payload.get("tid") != track_id or "sub" not in payload:
        return None
    try:
        user_id = int(payload["sub"])
        if not 0 < user_id <= 2**63-1:
            raise ValueError("invalid_user_id")
    except (ValueError, TypeError):
        return None
    user = db.get_user_by_id(user_id)
    if not user:
        return None
    return dict(user)

# --- FastAPI Dependencies ---

def _access_identity(token: Optional[str]) -> tuple[int, str, int]:
    """Validate a signed account token before identifying its session."""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Требуется авторизация",
            headers={"WWW-Authenticate": "Bearer"},
        )

    payload = decode_access_token(token)
    if (not payload or payload.get("scope") is not None or "sub" not in payload
            or type(payload.get("exp")) is not int):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Недействительный или истекший токен авторизации",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        user_id = int(payload["sub"])
        if not 0 < user_id <= 2**63-1:
            raise ValueError("invalid_user_id")
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Некорректный идентификатор пользователя в токене",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Pre-migration tokens have no jti. Use their verified signing input so
    # alternate encodings of the signature can't change the revocation key.
    token_id = payload.get("jti") or (
        "legacy-" + hashlib.sha256(token.rsplit(".", 1)[0].encode("ascii")).hexdigest()
    )
    return user_id, token_id, payload["exp"]


def create_logout_token(token: str) -> str:
    """A device can queue a logout while offline without keeping its access JWT."""
    _, token_id, expiry = _access_identity(token)
    return jwt.encode({
        "aud": LOGOUT_AUDIENCE, "scope": "logout", "jti": token_id, "exp": expiry,
    }, JWT_SECRET, algorithm=JWT_ALGORITHM)


def revoke_session(token: Optional[str]) -> None:
    # Only this endpoint accepts a logout-only proof. Retrying after a lost
    # response is safe, even when the session is already on the denylist.
    try:
        proof = jwt.decode(
            token, JWT_SECRET, algorithms=[JWT_ALGORITHM], audience=LOGOUT_AUDIENCE,
            options={"require": ["aud", "jti", "exp", "scope"]},
        )
    except jwt.PyJWTError:
        proof = None
    if proof and proof["scope"] == "logout":
        token_id, expiry = proof["jti"], proof["exp"]
    else:
        _, token_id, expiry = _access_identity(token)
    db.revoke_access_token(token_id, expiry)


def get_current_user(token: Optional[str] = Depends(oauth2_scheme)) -> dict:
    """Verify the account and session together for every Bearer request."""
    user_id, token_id, _ = _access_identity(token)
    user = db.get_user_by_id(user_id, access_token_id=token_id)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Сессия недействительна",
            headers={"WWW-Authenticate": "Bearer"},
        )
    user_dict = dict(user)
    user_dict["is_authenticated"] = True
    return user_dict

def get_stream_user(
    track_id: str,
    request: Request,
    token: Optional[str] = Depends(oauth2_scheme),
) -> dict:
    """
    Аутентификация стриминга: Bearer JWT либо media-тикет (?mt=).
    Тикет существует для <audio>, который не умеет отправлять заголовки.
    Приоритет у Bearer: веб-клиенты и iOS продолжают работать как раньше.
    """
    if token:
        return get_current_user(token)

    media_ticket = request.query_params.get("mt")
    if media_ticket:
        user = verify_media_ticket(media_ticket, track_id)
        if user:
            user["is_authenticated"] = True
            return user
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Недействительный или истекший media-тикет",
        )

    raise HTTPException(
        status_code=status.HTTP_401_UNAUTHORIZED,
        detail="Требуется авторизация",
        headers={"WWW-Authenticate": "Bearer"},
    )


def create_cover_ticket(user: dict, track_id: str) -> str:
    now = datetime.now(timezone.utc)
    return jwt.encode({
        "aud": "track-cover", "sub": str(user["id"]), "tid": track_id,
        "exp": now + timedelta(minutes=2),
    }, JWT_SECRET, algorithm=JWT_ALGORITHM)


def get_cover_user(request: Request, token: Optional[str] = Depends(oauth2_scheme)) -> dict:
    if token:
        return get_current_user(token)

    ticket = request.query_params.get("ct")
    track_id = request.path_params["track_id"]
    media_ticket = request.query_params.get("mt")
    if media_ticket:
        user = verify_media_ticket(media_ticket, track_id)
        if user:
            return {**user, "is_authenticated": True}
    if ticket:
        try:
            claims = jwt.decode(ticket, JWT_SECRET, algorithms=[JWT_ALGORITHM],
                                audience="track-cover", options={"require": ["sub", "exp", "tid"]})
            if claims["tid"] == track_id:
                user_id = int(claims["sub"])
                if 0 < user_id <= 2**63 - 1:
                    user = db.get_user_by_id(user_id)
                    if user:
                        return {**user, "is_authenticated": True}
        except (jwt.PyJWTError, ValueError, TypeError):
            pass
    raise HTTPException(status_code=401, detail="Требуется авторизация",
                        headers={"WWW-Authenticate": "Bearer"})


def get_optional_current_user(token: Optional[str] = Depends(oauth2_scheme)) -> Optional[dict]:
    """
    Опциональная аутентификация: для публичных эндпоинтов, которым известен
    пользователь, если токен передан.
    Нет токена -> None (эндпоинт сам решает, как отвечать);
    недействительный/просроченный токен или несуществующий пользователь -> 401.
    """
    if not token:
        return None
    return get_current_user(token)

def get_current_admin_user(current_user: dict = Depends(get_current_user)) -> dict:
    """Проверяет, что текущий пользователь обладает правами администратора."""
    if current_user.get("role") != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Требуются права администратора",
        )
    return current_user

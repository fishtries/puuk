from fastapi import APIRouter, Depends, HTTPException, Response, status
import sys
import os

# Поддержка импорта как внутри пакета brain, так и снаружи
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..")))

import db
from security import verify_password
from auth import (
    LoginRequest,
    VerifyCodeRequest,
    TokenResponse,
    UserProfile,
    create_access_token,
    create_logout_token,
    get_current_user,
    oauth2_scheme,
    revoke_session,
)

router = APIRouter()


def _session_headers(response: Response, token: str) -> None:
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Puuk-Logout-Token"] = create_logout_token(token)


@router.post("/login", response_model=TokenResponse, summary="Вход по логину и паролю")
def login(req: LoginRequest, response: Response):
    user = db.get_user_by_username(req.username)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверный логин или пароль"
        )
    
    if not user.get("password_hash") or not verify_password(req.password, user["password_hash"]):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверный логин или пароль"
        )
        
    token = create_access_token(user)
    _session_headers(response, token)
    return TokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserProfile(
            id=user["id"],
            username=user["username"],
            role=user["role"],
            telegram_id=user["telegram_id"],
            is_authenticated=True
        )
    )

@router.post("/verify-code", response_model=TokenResponse, summary="Вход по одноразовому Telegram-коду (OTP)")
def verify_code(req: VerifyCodeRequest, response: Response):
    code_clean = req.code.strip()
    user = db.verify_and_consume_auth_code(code_clean)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Неверный, использованный или просроченный код подтверждения"
        )
        
    token = create_access_token(user)
    _session_headers(response, token)
    return TokenResponse(
        access_token=token,
        token_type="bearer",
        user=UserProfile(
            id=user["id"],
            username=user["username"],
            role=user["role"],
            telegram_id=user["telegram_id"],
            is_authenticated=True
        )
    )

@router.get("/me", response_model=UserProfile, summary="Профиль текущего пользователя")
def get_my_profile(
    response: Response,
    current_user: dict = Depends(get_current_user),
    token: str = Depends(oauth2_scheme),
):
    _session_headers(response, token)
    return UserProfile(
        id=current_user["id"],
        username=current_user["username"],
        role=current_user["role"],
        telegram_id=current_user.get("telegram_id"),
        is_authenticated=current_user.get("is_authenticated", False)
    )


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT, summary="Завершить текущую сессию")
def logout(token: str = Depends(oauth2_scheme)):
    revoke_session(token)
    return Response(status_code=status.HTTP_204_NO_CONTENT, headers={"Cache-Control": "no-store"})

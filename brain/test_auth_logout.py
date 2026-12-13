import test_db_path  # noqa: F401 — must precede db/config

from datetime import datetime, timedelta, timezone
import sqlite3
import time
import uuid

import jwt
import pytest
from fastapi.testclient import TestClient

import auth
import db
from api import app


@pytest.fixture
def client():
    return TestClient(app)


def headers(token):
    return {"Authorization": f"Bearer {token}"}


def login(client):
    response = client.post("/api/auth/login", json={"username": "admin", "password": "admin"})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    return response.json()["access_token"], response.headers["x-puuk-logout-token"]


def test_logout_is_durable_idempotent_and_limited_to_one_session(client):
    token, _ = login(client)
    other, _ = login(client)
    assert auth.decode_access_token(token)["jti"] != auth.decode_access_token(other)["jti"]
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 200
    for _ in range(2):
        response = client.post("/api/auth/logout", headers=headers(token))
        assert response.status_code == 204
        assert response.content == b""
    db.init_db()
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 401
    assert client.get("/api/auth/me", headers=headers(other)).status_code == 200
    track = str(uuid.uuid4())
    assert client.get(f"/api/cover/{track}", headers=headers(token)).status_code == 401
    assert client.get(f"/api/stream/{track}", headers=headers(token)).status_code == 401
    assert client.post("/api/media-ticket", json={"track_id": track}, headers=headers(token)).status_code == 401


def test_logout_only_proof_can_never_open_a_session(client):
    token, proof = login(client)
    assert token != proof
    assert client.get("/api/auth/me", headers=headers(proof)).status_code == 401
    assert client.post("/api/auth/logout", headers=headers(proof)).status_code == 204
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 401


def test_logout_does_not_confirm_a_failed_commit(client, monkeypatch):
    token, proof = login(client)

    def failed_commit(*args):
        raise sqlite3.OperationalError("storage unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(db, "revoke_access_token", failed_commit)
        http = TestClient(app, raise_server_exceptions=False)
        assert http.post("/api/auth/logout", headers=headers(proof)).status_code >= 500
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 200
    assert client.post("/api/auth/logout", headers=headers(proof)).status_code == 204
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 401


def test_legacy_token_can_be_revoked_after_upgrade(client):
    user = db.get_user_by_username("admin")
    expiry = int(time.time()) + 600
    token = jwt.encode({"sub": str(user["id"]), "exp": expiry}, auth.JWT_SECRET, algorithm=auth.JWT_ALGORITHM)
    response = client.get("/api/auth/me", headers=headers(token))
    assert response.status_code == 200
    proof = response.headers["x-puuk-logout-token"]
    assert client.post("/api/auth/logout", headers=headers(proof)).status_code == 204
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 401
    assert client.post("/api/auth/logout", headers=headers(token)).status_code == 204


def test_otp_session_and_expired_row_cleanup(client):
    user = db.get_user_by_username("admin")
    expiry = (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()
    db.create_auth_code(user["id"], "492817", expiry)
    result = client.post("/api/auth/verify-code", json={"code": "492817"})
    token = result.json()["access_token"]
    token_id = auth.decode_access_token(token)["jti"]
    db.revoke_access_token("past", 1)
    assert client.post("/api/auth/logout", headers=headers(result.headers["x-puuk-logout-token"])).status_code == 204
    assert client.get("/api/auth/me", headers=headers(token)).status_code == 401
    conn = db.get_connection()
    try:
        rows = {r["token_id"] for r in conn.execute("SELECT token_id FROM revoked_access_tokens")}
        assert token_id in rows and "past" not in rows and token not in rows
    finally:
        conn.close()


def test_logout_rejects_missing_invalid_expired_and_media_tokens(client):
    user = db.get_user_by_username("admin")
    track = str(uuid.uuid4())
    for token in (
        None, "invalid", auth.create_media_ticket(user, track), auth.create_cover_ticket(user, track),
        auth.create_access_token(user, timedelta(minutes=-1)),
    ):
        response = client.post("/api/auth/logout", headers=headers(token) if token else {})
        assert response.status_code == 401

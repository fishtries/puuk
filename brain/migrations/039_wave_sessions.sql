CREATE TABLE IF NOT EXISTS wave_sessions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT NOT NULL,
    vibe TEXT NOT NULL,
    artist_id TEXT,
    request_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    next_cursor TEXT,
    state TEXT NOT NULL,
    picks TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, session_id)
);
CREATE INDEX IF NOT EXISTS wave_sessions_expiry ON wave_sessions(updated_at);

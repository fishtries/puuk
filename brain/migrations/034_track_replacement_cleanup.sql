-- A pending file must stay out of scans even if its track is deleted.
CREATE TABLE IF NOT EXISTS track_replacement_cleanup (
    rel_path TEXT PRIMARY KEY,
    track_id TEXT NOT NULL,
    fingerprint TEXT NOT NULL
);

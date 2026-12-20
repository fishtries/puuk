-- Independent of tracks so a committed delete can finish cleanup after a crash.
CREATE TABLE IF NOT EXISTS track_deletion_files (
    track_id TEXT PRIMARY KEY,
    original_path TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    device TEXT NOT NULL,
    inode TEXT NOT NULL
);

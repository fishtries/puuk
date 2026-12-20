-- Wave reads the blocked IDs on each selection. Leave playable tracks out.
CREATE INDEX IF NOT EXISTS idx_tracks_audio_review_blocked
    ON tracks(id) WHERE audio_review_blocked = 1;

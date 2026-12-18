ALTER TABLE user_wave_feedback ADD COLUMN wave_search_id TEXT;
ALTER TABLE user_wave_feedback ADD COLUMN wave_opening INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_wave_feedback ADD COLUMN wave_restarted INTEGER NOT NULL DEFAULT 0;

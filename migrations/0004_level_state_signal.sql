-- The level poller reads upstream's signal.json, which has no alert label or z-score.
ALTER TABLE level_state DROP COLUMN alert_level;
ALTER TABLE level_state DROP COLUMN z_score;

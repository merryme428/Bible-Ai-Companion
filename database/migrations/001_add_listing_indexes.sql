-- Security/performance migration for existing databases.
-- Fresh installs already get these indexes from database/schema.sql.
-- Run this once against databases created before the listing indexes existed.

USE sheeps_db;

ALTER TABLE bookmarks
    ADD INDEX idx_bookmarks_session_created (guest_session_id, created_at);

ALTER TABLE highlights
    ADD INDEX idx_highlights_session_created (guest_session_id, created_at);

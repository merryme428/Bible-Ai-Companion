
USE sheeps_db;

-- ==========================================
-- 1. GUEST SESSIONS
-- Stores anonymous user sessions
-- ==========================================

CREATE TABLE IF NOT EXISTS guest_sessions (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    token_hash CHAR(64) NOT NULL UNIQUE,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_seen_at DATETIME NULL,
    expires_at DATETIME NOT NULL,
    revoked_at DATETIME NULL,

    INDEX idx_guest_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 2. BOOKMARKS
-- Stores bookmarked Bible verses
-- ==========================================

CREATE TABLE IF NOT EXISTS bookmarks (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL,
    translation_code VARCHAR(30) NOT NULL DEFAULT 'eng_kjv',
    book_id CHAR(3) NOT NULL,
    chapter_number SMALLINT UNSIGNED NOT NULL,
    verse_number SMALLINT UNSIGNED NOT NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    INDEX idx_bookmarks_session_created (
        guest_session_id,
        created_at
    ),

    UNIQUE KEY uq_bookmark_verse (
        guest_session_id,
        translation_code,
        book_id,
        chapter_number,
        verse_number
    ),

    CONSTRAINT fk_bookmark_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 3. HIGHLIGHTS
-- Stores highlighted Bible verses
-- ==========================================

CREATE TABLE IF NOT EXISTS highlights (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL,
    translation_code VARCHAR(30) NOT NULL DEFAULT 'eng_kjv',
    book_id CHAR(3) NOT NULL,
    chapter_number SMALLINT UNSIGNED NOT NULL,
    verse_number SMALLINT UNSIGNED NOT NULL,
    highlight_color VARCHAR(20) NOT NULL DEFAULT 'sage',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    INDEX idx_highlights_session_created (
        guest_session_id,
        created_at
    ),

    UNIQUE KEY uq_highlight_verse (
        guest_session_id,
        translation_code,
        book_id,
        chapter_number,
        verse_number
    ),

    CONSTRAINT fk_highlight_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 4. NOTES
-- Stores personal Bible study notes
-- ==========================================

CREATE TABLE IF NOT EXISTS notes (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    translation_code VARCHAR(30) NULL,
    book_id CHAR(3) NULL,
    chapter_number SMALLINT UNSIGNED NULL,
    verse_number SMALLINT UNSIGNED NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    INDEX idx_notes_session (guest_session_id, updated_at),

    CONSTRAINT fk_notes_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 5. READING HISTORY
-- Stores recently opened Bible chapters
-- ==========================================

CREATE TABLE IF NOT EXISTS reading_history (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL,
    translation_code VARCHAR(30) NOT NULL DEFAULT 'eng_kjv',
    book_id CHAR(3) NOT NULL,
    chapter_number SMALLINT UNSIGNED NOT NULL,
    last_verse_number SMALLINT UNSIGNED NULL,
    last_read_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    UNIQUE KEY uq_reading_history (
        guest_session_id,
        translation_code,
        book_id,
        chapter_number
    ),

    INDEX idx_reading_recent (
        guest_session_id,
        last_read_at
    ),

    CONSTRAINT fk_history_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 6. AI CONVERSATIONS
-- Stores AI chat conversations
-- ==========================================

CREATE TABLE IF NOT EXISTS ai_conversations (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL,
    title VARCHAR(255) NOT NULL DEFAULT 'New conversation',
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    INDEX idx_conversation_session (
        guest_session_id,
        updated_at
    ),

    CONSTRAINT fk_conversation_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 7. AI MESSAGES
-- Stores individual AI chat messages
-- ==========================================

CREATE TABLE IF NOT EXISTS ai_messages (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    conversation_id BIGINT UNSIGNED NOT NULL,
    role ENUM('user', 'assistant') NOT NULL,
    content MEDIUMTEXT NOT NULL,
    citations JSON NULL,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,

    INDEX idx_messages_conversation (
        conversation_id,
        created_at
    ),

    CONSTRAINT fk_message_conversation
        FOREIGN KEY (conversation_id)
        REFERENCES ai_conversations(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 8. GUEST PREFERENCES
-- Stores reading and appearance preferences
-- ==========================================

CREATE TABLE IF NOT EXISTS guest_preferences (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    guest_session_id BIGINT UNSIGNED NOT NULL UNIQUE,
    theme ENUM('light', 'dark') NOT NULL DEFAULT 'light',
    font_size ENUM('small', 'medium', 'large') NOT NULL DEFAULT 'medium',
    default_translation VARCHAR(30) NOT NULL DEFAULT 'eng_kjv',
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    CONSTRAINT fk_preferences_session
        FOREIGN KEY (guest_session_id)
        REFERENCES guest_sessions(id)
        ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;


-- ==========================================
-- 9. DAILY DEVOTIONALS
-- Stores cached daily devotionals fetched once per day
-- from the Christ Himself API (no AI generation)
-- ==========================================

CREATE TABLE IF NOT EXISTS daily_devotionals (
    id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
    devotional_date DATE NOT NULL,
    language VARCHAR(10) NOT NULL DEFAULT 'en',
    source_name VARCHAR(120) NOT NULL DEFAULT 'Christ Himself',
    source_url VARCHAR(255) NOT NULL DEFAULT 'https://christhimself.com/',
    source_api_url VARCHAR(255) NOT NULL DEFAULT 'https://christhimself.com/api/v1/today',
    source_date VARCHAR(20) NULL,
    month_name VARCHAR(32) NULL,
    day_of_month TINYINT UNSIGNED NULL,
    morning_reference VARCHAR(120) NULL,
    evening_reference VARCHAR(120) NULL,
    payload JSON NOT NULL,
    fetched_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
        ON UPDATE CURRENT_TIMESTAMP,

    UNIQUE KEY uq_daily_devotional_date_lang (devotional_date, language),
    INDEX idx_daily_devotional_date (devotional_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4
  COLLATE=utf8mb4_unicode_ci;

-- Migration: add daily_devotionals table for daily devotional caching.
-- Fresh installs already create this table from database/schema.sql.
-- Run this once against existing databases (including Render MySQL).

USE sheeps_db;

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

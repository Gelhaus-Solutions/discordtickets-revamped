-- Migration: 20261206000000_user_dm_opt_out
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL has no `ADD COLUMN IF NOT EXISTS` and auto-commits per DDL statement,
-- so the add carries an information_schema guard to stay re-runnable.

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'dmOptOut') = 0,
    'ALTER TABLE `users` ADD COLUMN `dmOptOut` BOOLEAN NOT NULL DEFAULT false',
    'DO 0'
);
PREPARE add_users_dmoptout FROM @stmt;
EXECUTE add_users_dmoptout;
DEALLOCATE PREPARE add_users_dmoptout;

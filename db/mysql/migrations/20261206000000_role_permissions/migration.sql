-- Migration: 20261206000000_role_permissions
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL has no `ADD COLUMN IF NOT EXISTS` and auto-commits per DDL statement,
-- so the add carries an information_schema guard to stay re-runnable.

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'rolePermissions') = 0,
    'ALTER TABLE `guilds` ADD COLUMN `rolePermissions` JSON NULL',
    'DO 0'
);
PREPARE add_guilds_rolepermissions FROM @stmt;
EXECUTE add_guilds_rolepermissions;
DEALLOCATE PREPARE add_guilds_rolepermissions;

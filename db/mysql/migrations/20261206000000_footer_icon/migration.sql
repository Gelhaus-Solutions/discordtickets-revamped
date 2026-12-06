-- Migration: 20261206000000_footer_icon
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL has no `ADD COLUMN IF NOT EXISTS` and auto-commits per DDL statement,
-- so each add carries an information_schema guard to stay re-runnable.

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'footerIcon') = 0,
    'ALTER TABLE `guilds` ADD COLUMN `footerIcon` VARCHAR(191) NOT NULL DEFAULT ''guild''',
    'DO 0'
);
PREPARE add_guilds_footericon FROM @stmt;
EXECUTE add_guilds_footericon;
DEALLOCATE PREPARE add_guilds_footericon;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'footerIconVersion') = 0,
    'ALTER TABLE `guilds` ADD COLUMN `footerIconVersion` INTEGER NOT NULL DEFAULT 0',
    'DO 0'
);
PREPARE add_guilds_footericonversion FROM @stmt;
EXECUTE add_guilds_footericonversion;
DEALLOCATE PREPARE add_guilds_footericonversion;

CREATE TABLE IF NOT EXISTS `guildFooterIcons` (
    `contentType` VARCHAR(32) NOT NULL,
    `data`        LONGBLOB    NOT NULL,
    `guildId`     VARCHAR(19) NOT NULL,
    `updatedAt`   DATETIME(3) NOT NULL,

    PRIMARY KEY (`guildId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guildFooterIcons'
       AND CONSTRAINT_NAME = 'guildFooterIcons_guildId_fkey') = 0,
    'ALTER TABLE `guildFooterIcons` ADD CONSTRAINT `guildFooterIcons_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_guildfootericons_fk FROM @stmt;
EXECUTE add_guildfootericons_fk;
DEALLOCATE PREPARE add_guildfootericons_fk;

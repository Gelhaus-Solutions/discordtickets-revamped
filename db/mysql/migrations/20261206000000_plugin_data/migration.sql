-- Migration: 20261206000000_plugin_data
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL differences, all of them forced:
--   * `key` is a reserved word; every reference is backticked.
--   * No `ADD CONSTRAINT IF NOT EXISTS`, so the foreign key goes through the
--     information_schema + PREPARE/EXECUTE guard the automations migration uses.

-- CreateTable
CREATE TABLE IF NOT EXISTS `pluginData` (
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `guildId` VARCHAR(19) NULL,
    `key` VARCHAR(128) NOT NULL,
    `pluginId` VARCHAR(32) NOT NULL,
    `scope` VARCHAR(19) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,
    `value` JSON NOT NULL,

    INDEX `pluginData_guildId_idx`(`guildId`),
    PRIMARY KEY (`pluginId`, `scope`, `key`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE CONSTRAINT_SCHEMA = DATABASE() AND TABLE_NAME = 'pluginData'
       AND CONSTRAINT_NAME = 'pluginData_guildId_fkey') = 0,
    'ALTER TABLE `pluginData` ADD CONSTRAINT `pluginData_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_plugin_data_guild_fk FROM @stmt;
EXECUTE add_plugin_data_guild_fk;
DEALLOCATE PREPARE add_plugin_data_guild_fk;

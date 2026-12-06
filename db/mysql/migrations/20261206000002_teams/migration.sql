-- Migration: 20261206000002_teams
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL has no `ADD COLUMN IF NOT EXISTS` and auto-commits per DDL statement,
-- so the column and the foreign keys carry information_schema guards.

CREATE TABLE IF NOT EXISTS `teams` (
    `createdAt`   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `description` TEXT NULL,
    `guildId`     VARCHAR(19) NOT NULL,
    `id`          INTEGER NOT NULL AUTO_INCREMENT,
    `name`        VARCHAR(191) NOT NULL,
    `roleIds`     JSON NOT NULL,

    UNIQUE INDEX `teams_guildId_name_key`(`guildId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND COLUMN_NAME = 'teamId') = 0,
    'ALTER TABLE `categories` ADD COLUMN `teamId` INTEGER NULL',
    'DO 0'
);
PREPARE add_categories_teamid FROM @stmt;
EXECUTE add_categories_teamid;
DEALLOCATE PREPARE add_categories_teamid;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'teams' AND CONSTRAINT_NAME = 'teams_guildId_fkey') = 0,
    'ALTER TABLE `teams` ADD CONSTRAINT `teams_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_teams_guild_fk FROM @stmt;
EXECUTE add_teams_guild_fk;
DEALLOCATE PREPARE add_teams_guild_fk;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'categories' AND CONSTRAINT_NAME = 'categories_teamId_fkey') = 0,
    'ALTER TABLE `categories` ADD CONSTRAINT `categories_teamId_fkey` FOREIGN KEY (`teamId`) REFERENCES `teams`(`id`) ON DELETE SET NULL ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_categories_team_fk FROM @stmt;
EXECUTE add_categories_team_fk;
DEALLOCATE PREPARE add_categories_team_fk;

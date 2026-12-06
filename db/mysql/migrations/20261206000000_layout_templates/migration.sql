-- Migration: 20261206000000_layout_templates
-- Adds:   layout_templates   (saved Components v2 parts: a whole layout, one container or one block)
--
-- See the postgresql copy of this migration for the rationale.
-- `CREATE TABLE IF NOT EXISTS` keeps it re-runnable; the foreign key is part of
-- the table definition, so a table that exists already has it.

-- CreateTable
CREATE TABLE IF NOT EXISTS `layout_templates` (
    `content` JSON NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdById` VARCHAR(19) NULL,
    `description` VARCHAR(200) NULL,
    `guildId` VARCHAR(19) NOT NULL,
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(100) NOT NULL,
    `scope` VARCHAR(16) NOT NULL,
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `layout_templates_guildId_name_key`(`guildId`, `name`),
    PRIMARY KEY (`id`),
    CONSTRAINT `layout_templates_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

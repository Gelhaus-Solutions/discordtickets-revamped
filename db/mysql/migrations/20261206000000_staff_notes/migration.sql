-- Migration: 20261206000000_staff_notes
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL auto-commits per DDL statement, so every foreign key carries an
-- information_schema guard to stay re-runnable.

CREATE TABLE IF NOT EXISTS `notes` (
    `authorId`  VARCHAR(19) NOT NULL,
    `content`   TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `guildId`   VARCHAR(19) NOT NULL,
    `id`        INTEGER NOT NULL AUTO_INCREMENT,
    `ticketId`  VARCHAR(19) NULL,
    `updatedAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `userId`    VARCHAR(19) NULL,

    INDEX `notes_guildId_userId_idx`(`guildId`, `userId`),
    INDEX `notes_ticketId_idx`(`ticketId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notes' AND CONSTRAINT_NAME = 'notes_guildId_fkey') = 0,
    'ALTER TABLE `notes` ADD CONSTRAINT `notes_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_notes_guild_fk FROM @stmt;
EXECUTE add_notes_guild_fk;
DEALLOCATE PREPARE add_notes_guild_fk;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notes' AND CONSTRAINT_NAME = 'notes_ticketId_fkey') = 0,
    'ALTER TABLE `notes` ADD CONSTRAINT `notes_ticketId_fkey` FOREIGN KEY (`ticketId`) REFERENCES `tickets`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_notes_ticket_fk FROM @stmt;
EXECUTE add_notes_ticket_fk;
DEALLOCATE PREPARE add_notes_ticket_fk;

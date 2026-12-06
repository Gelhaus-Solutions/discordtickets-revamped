-- Migration: 20261206000001_blocklist_entries
-- See the postgresql copy of this migration for the rationale.
--
-- MySQL auto-commits per DDL statement, so the copy and the drop are separate
-- guarded steps. The copy only runs while `guilds.blocklist` exists and the
-- table is still empty for that guild, and the drop comes after it: a run that
-- stops in between is finished by running the file again, and never copies
-- twice. Needs JSON_TABLE (MySQL 8.0.4 and later).

CREATE TABLE IF NOT EXISTS `blocklistEntries` (
    `addedById`   VARCHAR(19) NULL,
    `createdAt`   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `expiresAt`   DATETIME(3) NULL,
    `guildId`     VARCHAR(19) NOT NULL,
    `id`          INTEGER NOT NULL AUTO_INCREMENT,
    `reason`      TEXT NULL,
    `removedAt`   DATETIME(3) NULL,
    `removedById` VARCHAR(19) NULL,
    `targetId`    VARCHAR(19) NOT NULL,
    `targetType`  ENUM('ROLE', 'USER') NULL,

    INDEX `blocklistEntries_guildId_targetId_idx`(`guildId`, `targetId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'blocklistEntries'
       AND CONSTRAINT_NAME = 'blocklistEntries_guildId_fkey') = 0,
    'ALTER TABLE `blocklistEntries` ADD CONSTRAINT `blocklistEntries_guildId_fkey` FOREIGN KEY (`guildId`) REFERENCES `guilds`(`id`) ON DELETE CASCADE ON UPDATE CASCADE',
    'DO 0'
);
PREPARE add_blocklistentries_fk FROM @stmt;
EXECUTE add_blocklistentries_fk;
DEALLOCATE PREPARE add_blocklistentries_fk;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'blocklist') = 1,
    'INSERT INTO `blocklistEntries` (`guildId`, `targetId`)
     SELECT DISTINCT g.`id`, jt.`target`
     FROM `guilds` g,
          JSON_TABLE(
              IF(JSON_TYPE(g.`blocklist`) = ''ARRAY'', g.`blocklist`, JSON_ARRAY()),
              ''$[*]'' COLUMNS (`target` VARCHAR(40) PATH ''$'' NULL ON ERROR NULL ON EMPTY)
          ) jt
     WHERE jt.`target` REGEXP ''^[0-9]{17,19}$''
       AND NOT EXISTS (SELECT 1 FROM `blocklistEntries` b WHERE b.`guildId` = g.`id`)',
    'DO 0'
);
PREPARE copy_blocklist FROM @stmt;
EXECUTE copy_blocklist;
DEALLOCATE PREPARE copy_blocklist;

SET @stmt := IF(
    (SELECT COUNT(*) FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'blocklist') = 1,
    'ALTER TABLE `guilds` DROP COLUMN `blocklist`',
    'DO 0'
);
PREPARE drop_guilds_blocklist FROM @stmt;
EXECUTE drop_guilds_blocklist;
DEALLOCATE PREPARE drop_guilds_blocklist;

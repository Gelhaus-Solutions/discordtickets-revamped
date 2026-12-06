-- Migration: 20261206000001_blocklist_entries
-- Adds:    "blocklistEntries" — who is blocked, why, by whom, when, until when
-- Removes: guilds.blocklist (a bare JSON array of role and member IDs)
--
-- Every ID in an existing array becomes an active entry with no reason, no
-- author ("addedById" NULL: it predates the audit trail), no expiry and no
-- "targetType": the array never said whether an ID was a member or a role, and
-- the check matches on the ID alone. Duplicates and non-string elements are
-- dropped. Nothing changes for a server on upgrade: the same IDs are blocked.
--
-- Entries are never edited into oblivion: removing one sets "removedAt" and
-- "removedById", so the table is the history. "reason" is encrypted by the
-- application.
--
-- Re-runnable: the copy and the drop happen together, in one block, and only
-- while the old column exists.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BlocklistTargetType') THEN
        CREATE TYPE "BlocklistTargetType" AS ENUM ('ROLE', 'USER');
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS "blocklistEntries" (
    "addedById"   VARCHAR(19),
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt"   TIMESTAMP(3),
    "guildId"     VARCHAR(19) NOT NULL,
    "id"          SERIAL NOT NULL,
    "reason"      TEXT,
    "removedAt"   TIMESTAMP(3),
    "removedById" VARCHAR(19),
    "targetId"    VARCHAR(19) NOT NULL,
    "targetType"  "BlocklistTargetType",

    CONSTRAINT "blocklistEntries_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "blocklistEntries_guildId_targetId_idx" ON "blocklistEntries"("guildId", "targetId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'blocklistEntries_guildId_fkey') THEN
        ALTER TABLE "blocklistEntries" ADD CONSTRAINT "blocklistEntries_guildId_fkey" FOREIGN KEY ("guildId") REFERENCES "guilds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;

    IF EXISTS (SELECT 1 FROM information_schema.columns
               WHERE table_schema = current_schema() AND table_name = 'guilds' AND column_name = 'blocklist') THEN
        INSERT INTO "blocklistEntries" ("guildId", "targetId")
        SELECT DISTINCT g."id", t.target
        FROM "guilds" g
        CROSS JOIN LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(g."blocklist") = 'array' THEN g."blocklist" ELSE '[]'::jsonb END
        ) AS el(j)
        CROSS JOIN LATERAL (SELECT el.j #>> '{}' AS target WHERE jsonb_typeof(el.j) = 'string') AS t
        WHERE t.target ~ '^[0-9]{17,19}$';
        ALTER TABLE "guilds" DROP COLUMN "blocklist";
    END IF;
END $$;

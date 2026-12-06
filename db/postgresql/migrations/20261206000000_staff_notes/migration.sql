-- Migration: 20261206000000_staff_notes
-- Adds: notes — staff notes on a member (all their tickets) or on one ticket
--
-- Exactly one of "userId" and "ticketId" is set; src/lib/notes.js enforces it
-- rather than a CHECK constraint, which MySQL only honours from 8.0.16.
--
-- "userId" and "authorId" are plain snowflakes, not foreign keys: the users
-- table only holds people who have opened or claimed a ticket, a note may be
-- about someone who has not, and staff leave. "content" is encrypted by the
-- application, like every free-text field members or staff write.
--
-- Deleting a ticket deletes its notes; deleting the guild deletes all of them.

CREATE TABLE IF NOT EXISTS "notes" (
    "authorId"  VARCHAR(19) NOT NULL,
    "content"   TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "guildId"   VARCHAR(19) NOT NULL,
    "id"        SERIAL NOT NULL,
    "ticketId"  VARCHAR(19),
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "userId"    VARCHAR(19),

    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "notes_guildId_userId_idx" ON "notes"("guildId", "userId");
CREATE INDEX IF NOT EXISTS "notes_ticketId_idx" ON "notes"("ticketId");

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notes_guildId_fkey') THEN
        ALTER TABLE "notes" ADD CONSTRAINT "notes_guildId_fkey" FOREIGN KEY ("guildId") REFERENCES "guilds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notes_ticketId_fkey') THEN
        ALTER TABLE "notes" ADD CONSTRAINT "notes_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

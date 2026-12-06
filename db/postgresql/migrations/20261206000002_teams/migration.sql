-- Migration: 20261206000002_teams
-- Adds: teams              — a named group of staff roles
--       categories.teamId  — the team that handles the category
--
-- A category with a team counts the team's roles as staff in addition to its
-- own (inherited) staffRoles; see src/lib/teams.js. Deleting a team detaches
-- its categories (ON DELETE SET NULL) rather than deleting them. Existing
-- categories have no team and behave exactly as before.

CREATE TABLE IF NOT EXISTS "teams" (
    "createdAt"   TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "description" TEXT,
    "guildId"     VARCHAR(19) NOT NULL,
    "id"          SERIAL NOT NULL,
    "name"        TEXT NOT NULL,
    "roleIds"     JSONB NOT NULL,

    CONSTRAINT "teams_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "teams_guildId_name_key" ON "teams"("guildId", "name");

ALTER TABLE "categories" ADD COLUMN IF NOT EXISTS "teamId" INTEGER;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'teams_guildId_fkey') THEN
        ALTER TABLE "teams" ADD CONSTRAINT "teams_guildId_fkey" FOREIGN KEY ("guildId") REFERENCES "guilds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'categories_teamId_fkey') THEN
        ALTER TABLE "categories" ADD CONSTRAINT "categories_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "teams"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- Migration: 20261206000000_footer_icon
-- Adds: guilds.footerIcon        — which image the embed footer carries
--       guilds.footerIconVersion — bumped per upload, 0 when there is none
--       guildFooterIcons         — the uploaded image, one row per guild
--
-- DEFAULT 'guild' is what every footer showed before this migration (the server's
-- own icon), so nothing changes on upgrade and no row needs backfilling.
--
-- The image is a table of its own rather than a column on guilds: most code reads
-- the whole guild row on every interaction, and an image has no business riding
-- along. The bytes are served from the public footer-icon route.

ALTER TABLE "guilds" ADD COLUMN IF NOT EXISTS "footerIcon" TEXT NOT NULL DEFAULT 'guild';
ALTER TABLE "guilds" ADD COLUMN IF NOT EXISTS "footerIconVersion" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS "guildFooterIcons" (
    "contentType" VARCHAR(32)  NOT NULL,
    "data"        BYTEA        NOT NULL,
    "guildId"     VARCHAR(19)  NOT NULL,
    "updatedAt"   TIMESTAMP(3) NOT NULL,

    CONSTRAINT "guildFooterIcons_pkey" PRIMARY KEY ("guildId")
);

DO $$
BEGIN
    ALTER TABLE "guildFooterIcons"
        ADD CONSTRAINT "guildFooterIcons_guildId_fkey"
        FOREIGN KEY ("guildId") REFERENCES "guilds"("id")
        ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION
    WHEN duplicate_object THEN NULL;
END $$;

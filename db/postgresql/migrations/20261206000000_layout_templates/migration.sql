-- Migration: 20261206000000_layout_templates
-- Adds:   layout_templates   (saved Components v2 parts: a whole layout, one container or one block)
--
-- `content` holds the part in the shape the block editor stores in `panels.layout`;
-- `scope` says which part it is. One name per server.

-- CreateTable
CREATE TABLE IF NOT EXISTS "layout_templates" (
    "content" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" VARCHAR(19),
    "description" VARCHAR(200),
    "guildId" VARCHAR(19) NOT NULL,
    "id" SERIAL NOT NULL,
    "name" VARCHAR(100) NOT NULL,
    "scope" VARCHAR(16) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "layout_templates_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "layout_templates_guildId_name_key" ON "layout_templates"("guildId", "name");

-- AddForeignKey
DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'layout_templates_guildId_fkey') THEN
        ALTER TABLE "layout_templates" ADD CONSTRAINT "layout_templates_guildId_fkey" FOREIGN KEY ("guildId") REFERENCES "guilds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

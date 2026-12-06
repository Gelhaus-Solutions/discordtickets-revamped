-- Migration: 20261206000000_plugin_data
-- Adds:   pluginData  (what an operator-installed plugin keeps, per plugin,
--                      server and key; see src/lib/plugins/storage.js)
--
-- `scope` is the server id, or '' for a plugin's global data. It is in the
-- primary key because a unique index treats NULLs as distinct, so `guildId`
-- (NULL for global data) could not make a global key unique. `guildId` carries
-- the foreign key, which is what removes a server's plugin data with the server.
--
-- `value` holds { v: <value> } so a plugin can keep a bare null.

-- CreateTable
CREATE TABLE IF NOT EXISTS "pluginData" (
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "guildId" VARCHAR(19),
    "key" VARCHAR(128) NOT NULL,
    "pluginId" VARCHAR(32) NOT NULL,
    "scope" VARCHAR(19) NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "value" JSONB NOT NULL,

    CONSTRAINT "pluginData_pkey" PRIMARY KEY ("pluginId", "scope", "key")
);

-- CreateIndex
CREATE INDEX IF NOT EXISTS "pluginData_guildId_idx" ON "pluginData"("guildId");

-- AddForeignKey
DO $$ BEGIN
    ALTER TABLE "pluginData" ADD CONSTRAINT "pluginData_guildId_fkey" FOREIGN KEY ("guildId") REFERENCES "guilds"("id") ON DELETE CASCADE ON UPDATE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

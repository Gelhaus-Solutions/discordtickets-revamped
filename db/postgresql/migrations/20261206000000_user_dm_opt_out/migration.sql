-- Migration: 20261206000000_user_dm_opt_out
-- Adds: users.dmOptOut — a member's own refusal of direct messages from the bot
--
-- guilds.disableDMs switches DMs off for a whole server. This is the member's
-- side of it, set with /dms and honoured in every server they share with the
-- bot. A DM goes out only when the server allows it and the member has not
-- opted out; the server's switch is never overridden by a member opting in.
--
-- NOT NULL DEFAULT false: everyone keeps receiving what they receive today.
-- A user row exists only once the member has sent a message or opened or closed
-- a ticket, so the setting is written with an upsert and a missing row reads as
-- not opted out.

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "dmOptOut" BOOLEAN NOT NULL DEFAULT false;

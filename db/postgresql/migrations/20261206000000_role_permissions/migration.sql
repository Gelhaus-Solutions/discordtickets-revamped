-- Migration: 20261206000000_role_permissions
-- Adds: guilds.rolePermissions — which dashboard areas a role may open
--
-- `{ "<roleId>": ["feedback" | "settings" | "staff", ...] }`, read by
-- src/lib/permissions.js on top of the Discord-derived privilege level.
--
-- Nullable, and NULL grants nothing: every existing guild keeps the access it
-- has today (MANAGE_GUILD for settings and feedback, a staff role for the
-- staff dashboard). Not one of the inheritable columns, so it carries no
-- category counterpart. Deliberately absent from the importer's allow-list:
-- role IDs belong to one server.

ALTER TABLE "guilds" ADD COLUMN IF NOT EXISTS "rolePermissions" JSONB;

'use strict';

/**
 * Per-role grants for the dashboard, layered over the Discord-derived levels.
 *
 * `getPrivilegeLevel` (lib/users.js) still decides who is an operator, the
 * owner, a manager or staff. This adds three things a role can be handed on
 * top of that, stored as `Guild.rolePermissions` (`{ [roleId]: string[] }`):
 *
 *  - `settings`: the settings dashboard and every /api/admin route
 *  - `staff`: the staff dashboard (ticket queue)
 *  - `feedback`: the feedback pages, comments and authors included
 *
 * Nothing here removes access. Level 2 and above (owner, MANAGE_GUILD,
 * operator) holds every permission whatever the map says, so an admin cannot
 * lock themselves out, and a configured staff role keeps `staff` as before. A
 * guild that never sets the map behaves exactly as it did.
 *
 * Kept free of discord.js and the database so the rules can be tested on their
 * own; lib/users.js feeds it.
 */

const PERMISSIONS = Object.freeze(['feedback', 'settings', 'staff']);

/** Level at which every permission is held without being granted. */
const ADMIN_LEVEL = 2;

/** What a configured staff role has always had. */
const STAFF_BASELINE = Object.freeze(['staff']);

const isSnowflake = value => typeof value === 'string' && /^\d{17,20}$/.test(value);

/**
 * Check a map a client sent. Throws with a message the dashboard shows as is.
 *
 * @param {unknown} value
 * @returns {Record<string, string[]>} the map, sorted and without empty roles
 */
function validateRolePermissions(value) {
	if (value === null) return {};
	if (typeof value !== 'object' || Array.isArray(value)) {
		throw new Error('rolePermissions must be an object of role IDs to permission lists.');
	}
	const out = {};
	for (const roleId of Object.keys(value).sort()) {
		if (!isSnowflake(roleId)) throw new Error(`rolePermissions has "${roleId}", which is not a role ID.`);
		const list = value[roleId];
		if (!Array.isArray(list) || !list.every(p => typeof p === 'string')) {
			throw new Error(`rolePermissions for ${roleId} must be a list of permissions.`);
		}
		const unknown = list.find(p => !PERMISSIONS.includes(p));
		if (unknown !== undefined) {
			throw new Error(`rolePermissions has an unknown permission "${unknown}". Known: ${PERMISSIONS.join(', ')}.`);
		}
		const unique = [...new Set(list)].sort();
		if (unique.length) out[roleId] = unique;
	}
	return out;
}

/**
 * A stored map made safe to read: a malformed column grants nothing rather
 * than throwing inside an access check.
 *
 * @param {unknown} value
 * @returns {Record<string, string[]>}
 */
function readRolePermissions(value) {
	try {
		return validateRolePermissions(value ?? null);
	} catch {
		return {};
	}
}

/** Same map, same grants? Key order and duplicates do not count. */
function sameRolePermissions(a, b) {
	return JSON.stringify(readRolePermissions(a)) === JSON.stringify(readRolePermissions(b));
}

/**
 * @param {object} input
 * @param {number} input.level `getPrivilegeLevel`'s answer; -1 is not a member
 * @param {Iterable<string>} input.roleIds the member's role IDs
 * @param {unknown} input.rolePermissions the guild's stored map
 * @returns {Set<string>}
 */
function resolvePermissions({
	level, roleIds, rolePermissions,
}) {
	if (level < 0) return new Set();
	if (level >= ADMIN_LEVEL) return new Set(PERMISSIONS);
	const granted = new Set(level >= 1 ? STAFF_BASELINE : []);
	const map = readRolePermissions(rolePermissions);
	for (const roleId of roleIds) {
		for (const permission of map[roleId] ?? []) granted.add(permission);
	}
	return granted;
}

/**
 * What a settings save does to the map. Only a manager may change it,
 * otherwise a role granted `settings` could hand itself the other areas; the
 * dashboard sends the stored map back on every save, so an unchanged one is
 * not a change.
 *
 * @param {object} input
 * @param {unknown} input.requested the request body's value; throws if invalid
 * @param {unknown} input.stored the column as it is now
 * @param {number} input.level the requester's privilege level
 * @returns {{ changed: false } | { changed: true, forbidden: boolean, value: Record<string, string[]> | null }}
 * `value` is what to store, `null` for an empty map
 */
function planRolePermissionsChange({
	level, requested, stored,
}) {
	const next = validateRolePermissions(requested ?? null);
	if (sameRolePermissions(stored, next)) return { changed: false };
	return {
		changed: true,
		forbidden: level < ADMIN_LEVEL,
		value: Object.keys(next).length ? next : null,
	};
}

module.exports = {
	ADMIN_LEVEL,
	planRolePermissionsChange,
	PERMISSIONS,
	readRolePermissions,
	resolvePermissions,
	sameRolePermissions,
	validateRolePermissions,
};

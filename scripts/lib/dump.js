/**
 * What `db.dump` writes and `db.restore` reads back, kept in one place so the
 * two cannot drift apart.
 *
 * Restore empties the database by deleting the servers and users, and every
 * other row goes with them through `ON DELETE CASCADE`. So a table missing
 * from this list is not merely left out of a dump: it is wiped by the restore.
 * That is how plugin data, automations and feedback answers were lost.
 * `scripts/check-dump.js` compares the list with both schemas.
 */

const inheritance = require('../../src/lib/settings/inheritance.js');

const {
	CATEGORY_JSON_NULLABLE, GUILD_JSON_NULLABLE, dbNulls,
} = inheritance;

// Order matters: restore replays these as createMany in list order, so a
// model comes after everything it has a foreign key to.
const MODELS = [
	'user',
	'guild',
	'pluginData',
	'panel',
	'tag',
	'category',
	'question',
	'ticket',
	'feedback',
	'feedbackAnswer',
	'questionAnswer',
	'archivedChannel',
	'archivedRole',
	'archivedUser',
	'archivedMessage',
	'automation',
	'automationRun',
];

/**
 * The queries that replace the database with a dump.
 * @param {object} prisma
 * @param {Array<[string, object[]]>} dump as `db.dump` writes it
 * @returns {{
 *   backupLinks: Array<{ id: number, backupCategoryId: number }>,
 *   deletes: object[],
 *   inserts: object[],
 *   models: string[],
 * }} `models[i]` is what `inserts[i]` writes
 */
function restorePlan(prisma, dump) {
	if (!Array.isArray(dump)) throw new Error('Not a dump: expected a list of [table, rows]');
	const unknown = dump.map(([model]) => model).filter(model => !MODELS.includes(model));
	if (unknown.length) {
		throw new Error(`The dump holds tables this version does not know: ${unknown.join(', ')}`);
	}

	// List order, not the dump's: a dump written before a table existed, or by
	// upstream, has its own order, and an older one may lack tables entirely.
	const entries = [...dump].sort(([a], [b]) => MODELS.indexOf(a) - MODELS.indexOf(b));

	// `categories.backupCategoryId` is a self-reference added by this fork. A
	// multi-row insert where one category points at another that hasn't been
	// inserted yet violates the constraint on MySQL (InnoDB checks foreign keys
	// per row), so the links are stripped here and reapplied afterwards.
	const backupLinks = [];

	// A dump taken after guild-level category defaults exist carries `null` for
	// every setting the guild or category inherits. Written back as a bare
	// `null`, a nullable Json column stores the JSON `null` literal instead of
	// SQL NULL, which reads back identically through Prisma and so looks fine,
	// while leaving the database holding two different values for "inherit".
	const inserts = entries.map(([model, data]) => {
		if (model === 'category') {
			const rows = data.map(category => {
				if (category.backupCategoryId !== null && category.backupCategoryId !== undefined) {
					backupLinks.push({
						backupCategoryId: category.backupCategoryId,
						id: category.id,
					});
				}
				return dbNulls({
					...category,
					backupCategoryId: null,
				}, CATEGORY_JSON_NULLABLE);
			});
			return prisma.category.createMany({ data: rows });
		}
		if (model === 'guild') {
			return prisma.guild.createMany({ data: data.map(guild => dbNulls(guild, GUILD_JSON_NULLABLE)) });
		}
		return prisma[model].createMany({ data });
	});

	return {
		backupLinks,
		deletes: [
			// A plugin's global data belongs to no server, so deleting the servers
			// does not cascade to it, and restoring it over itself would collide.
			prisma.pluginData.deleteMany(),
			prisma.guild.deleteMany(),
			prisma.user.deleteMany(),
		],
		inserts,
		models: entries.map(([model]) => model),
	};
}

module.exports = {
	MODELS,
	restorePlan,
};

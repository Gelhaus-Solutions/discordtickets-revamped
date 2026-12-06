/**
 * A plugin's own data: a key-value store per server and one global, in the
 * bot's database.
 *
 * Rows, not memory, for the same reason nothing else in the bot keeps state in
 * the process: a run that parks on a wait resumes on whichever process holds the
 * server, and with several processes each holds only some of them. Whatever a
 * plugin remembers has to be where every process can read it.
 *
 * Every row belongs to one plugin (`pluginId` is part of the key and is never a
 * parameter), so a plugin cannot read another's data through this API. A
 * server's rows are removed with the server: `guildId` is a foreign key with
 * `ON DELETE CASCADE`, the same as a ticket's.
 */

const {
	LIMITS,
	PluginError,
	SNOWFLAKE,
} = require('./constants');

const KEY = /^[A-Za-z0-9_.:/-]+$/;

/** Prisma's "foreign key constraint failed". */
const FK_VIOLATION = 'P2003';

function checkKey(key) {
	if (typeof key !== 'string' || !key || key.length > LIMITS.storageKeyLength || !KEY.test(key)) {
		throw new PluginError('invalid_key', `A storage key is 1-${LIMITS.storageKeyLength} characters from A-Z a-z 0-9 _ . : / -`);
	}
}

/** The value as it will be stored, or a fault if it cannot be. */
function encode(value) {
	let text;
	try {
		text = JSON.stringify({ v: value });
	} catch {
		throw new PluginError('invalid_value', 'The value cannot be stored as JSON');
	}
	// `JSON.stringify` drops a bare `undefined` to `{}`; storing "nothing" is a
	// delete, and saying so beats a key that reads back as undefined.
	if (value === undefined || typeof value === 'function' || typeof value === 'symbol') {
		throw new PluginError('invalid_value', 'Use delete() to remove a key');
	}
	if (Buffer.byteLength(text) > LIMITS.storageValueBytes) {
		throw new PluginError('value_too_large', `A value may be up to ${LIMITS.storageValueBytes} bytes`);
	}
	return JSON.parse(text);
}

class PluginStorage {
	/**
	 * @param {() => object} getPrisma read at use: the client's prisma is not
	 *   there yet when plugins are constructed
	 * @param {string} pluginId
	 */
	constructor(getPrisma, pluginId) {
		this.getPrisma = getPrisma;
		this.pluginId = pluginId;
	}

	/** The store for one server, or the global one when `guildId` is null. */
	scope(guildId = null) {
		if (guildId !== null && !SNOWFLAKE.test(String(guildId))) throw new PluginError('invalid_guild', 'guildId must be a Discord id');
		const scope = guildId === null ? '' : String(guildId);
		const pluginId = this.pluginId;
		const table = () => this.getPrisma().pluginData;
		const id = key => ({
			pluginId_scope_key: {
				key,
				pluginId,
				scope,
			},
		});

		const write = async (key, data) => {
			try {
				await table().upsert({
					create: {
						...data,
						guildId: guildId === null ? null : scope,
						key,
						pluginId,
						scope,
					},
					update: data,
					where: id(key),
				});
			} catch (error) {
				if (error?.code !== FK_VIOLATION || guildId === null) throw error;
				// A server the bot is in but has not yet written a row for.
				await this.getPrisma().guild.upsert({
					create: { id: scope },
					update: {},
					where: { id: scope },
				});
				await table().upsert({
					create: {
						...data,
						guildId: scope,
						key,
						pluginId,
						scope,
					},
					update: data,
					where: id(key),
				});
			}
		};

		return {
			async delete(key) {
				checkKey(key);
				const { count } = await table().deleteMany({
					where: {
						key,
						pluginId,
						scope,
					},
				});
				return count > 0;
			},

			async get(key) {
				checkKey(key);
				const row = await table().findUnique({ where: id(key) });
				return row ? row.value?.v : undefined;
			},

			/** Keys beginning with `prefix`, up to 1000. */
			async keys(prefix = '') {
				if (typeof prefix !== 'string' || prefix.length > LIMITS.storageKeyLength) throw new PluginError('invalid_key', 'prefix is too long');
				const rows = await table().findMany({
					orderBy: { key: 'asc' },
					select: { key: true },
					take: 1000,
					where: {
						key: { startsWith: prefix },
						pluginId,
						scope,
					},
				});
				return rows.map(row => row.key);
			},

			async set(key, value) {
				checkKey(key);
				const data = { value: encode(value) };
				const existing = await table().findUnique({
					select: { key: true },
					where: id(key),
				});
				if (!existing) {
					const used = await table().count({
						where: {
							pluginId,
							scope,
						},
					});
					if (used >= LIMITS.storageKeysPerScope) {
						throw new PluginError('storage_full', `A plugin may keep up to ${LIMITS.storageKeysPerScope} keys per server`);
					}
				}
				await write(key, data);
			},
		};
	}
}

module.exports = {
	PluginStorage,
	checkKey,
	encode,
};

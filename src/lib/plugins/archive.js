/**
 * A server's plugin data in a server export, and back on import.
 *
 * A plugin's storage is its own: the server's admins, who run the export, may
 * neither read it nor change it. So the rows travel as one sealed entry, a line
 * per key encrypted with AES-256-GCM under a key derived from the instance's
 * ENCRYPTION_KEY. The entry opens on this instance, or one sharing the key, and
 * is left out of the import anywhere else.
 *
 * Once open, nothing reaches Prisma unchecked either: each line is rebuilt from
 * the three fields a row carries and held to the same rules `api.storage`
 * applies when a plugin writes (key format, value size, keys per server), and
 * the scope is always the importing server's, never one the archive names.
 *
 * Entry layout: MAGIC (4 bytes), IV (12), ciphertext, GCM tag (16).
 */

const {
	createCipheriv, createDecipheriv, hkdfSync, randomBytes,
} = require('crypto');
const { Readable } = require('stream');
const {
	LIMITS,
	PLUGIN_ID,
} = require('./constants');
const { checkKey } = require('./storage');

const ENTRY = 'plugins.sealed';

const MAGIC = Buffer.from('DTP1');
const IV_BYTES = 12;
const TAG_BYTES = 16;

const FIELDS = ['key', 'pluginId', 'value'];

const BATCH = 500;

/**
 * One line per key of a server's plugin data, read in batches.
 * @param {object} prisma
 * @param {string} guildId
 * @param {() => void} [heartbeat]
 */
async function* exportLines(prisma, guildId, heartbeat = () => { }) {
	const findOptions = {
		orderBy: [{ pluginId: 'asc' }, { key: 'asc' }],
		select: {
			key: true,
			pluginId: true,
			scope: true,
			value: true,
		},
		take: BATCH,
		where: { guildId },
	};
	for (;;) {
		const batch = await prisma.pluginData.findMany(findOptions);
		heartbeat();
		for (const row of batch) {
			yield JSON.stringify({
				key: row.key,
				pluginId: row.pluginId,
				value: row.value,
			}) + '\n';
		}
		if (batch.length < BATCH) return;
		const last = batch[batch.length - 1];
		findOptions.cursor = {
			pluginId_scope_key: {
				key: last.key,
				pluginId: last.pluginId,
				scope: last.scope,
			},
		};
		findOptions.skip = 1;
	}
}

/**
 * The sealing key, or null where the instance has no ENCRYPTION_KEY.
 * @param {string} [secret]
 */
function sealingKey(secret = process.env.ENCRYPTION_KEY) {
	if (!secret) return null;
	return Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), 'discord-tickets:plugin-export:v1', 32));
}

/**
 * The sealed entry: `exportLines`, encrypted as they are read.
 * @param {Buffer} key from `sealingKey`
 * @param {AsyncIterable<string>} lines
 */
async function* seal(key, lines) {
	const iv = randomBytes(IV_BYTES);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	cipher.setAAD(MAGIC);
	yield Buffer.concat([MAGIC, iv]);
	for await (const line of lines) {
		const out = cipher.update(line, 'utf8');
		if (out.length) yield out;
	}
	const last = cipher.final();
	if (last.length) yield last;
	yield cipher.getAuthTag();
}

/**
 * Opens a sealed entry. Nothing of it is used before the tag is checked.
 * @param {Buffer} key from `sealingKey`
 * @param {AsyncIterable<Buffer>} stream the entry
 * @returns {Promise<Readable|null>} the plaintext, or null when the entry was
 * sealed under another key, altered or cut short
 */
async function open(key, stream) {
	let head = Buffer.alloc(0);
	let decipher = null;
	let tail = Buffer.alloc(0);
	const plain = [];
	for await (const chunk of stream) {
		let data = chunk;
		if (!decipher) {
			head = Buffer.concat([head, data]);
			if (head.length < MAGIC.length + IV_BYTES) continue;
			if (!head.subarray(0, MAGIC.length).equals(MAGIC)) return null;
			decipher = createDecipheriv('aes-256-gcm', key, head.subarray(MAGIC.length, MAGIC.length + IV_BYTES));
			decipher.setAAD(MAGIC);
			data = head.subarray(MAGIC.length + IV_BYTES);
		}
		// The last 16 bytes are the tag, so they are held back until the end.
		tail = Buffer.concat([tail, data]);
		if (tail.length > TAG_BYTES) {
			plain.push(decipher.update(tail.subarray(0, tail.length - TAG_BYTES)));
			tail = Buffer.from(tail.subarray(tail.length - TAG_BYTES));
		}
	}
	if (!decipher || tail.length < TAG_BYTES) return null;
	try {
		decipher.setAuthTag(tail);
		plain.push(decipher.final());
	} catch {
		return null;
	}
	return Readable.from(plain);
}

/**
 * Collects an archive's plugin data for one server, refusing anything a
 * plugin could not have stored itself.
 */
class PluginRows {
	/** @param {string} guildId the importing server */
	constructor(guildId) {
		this.guildId = guildId;
		this.rows = [];
		this.seen = new Set();
		this.perPlugin = new Map();
	}

	/**
	 * @param {string} line one line of the entry
	 * @param {number} number its line number, for the error
	 */
	add(line, number) {
		if (!line.trim()) return;
		const fail = reason => {
			throw new Error(`Archive contains invalid plugin data on line ${number}: ${reason}`);
		};

		let raw;
		try {
			raw = JSON.parse(line);
		} catch {
			fail('not JSON');
		}
		if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('not an object');
		for (const field of Object.keys(raw)) {
			if (!FIELDS.includes(field)) fail(`unexpected field "${field}"`);
		}

		const {
			key, pluginId, value,
		} = raw;
		if (typeof pluginId !== 'string' || !PLUGIN_ID.test(pluginId)) fail('invalid plugin id');
		try {
			checkKey(key);
		} catch (error) {
			fail(error.message);
		}
		// Stored as `{ v: <value> }`, the shape `api.storage` writes.
		if (!value || typeof value !== 'object' || Array.isArray(value) || !('v' in value) || Object.keys(value).length !== 1) {
			fail('invalid value');
		}
		if (Buffer.byteLength(JSON.stringify(value)) > LIMITS.storageValueBytes) {
			fail(`a value may be up to ${LIMITS.storageValueBytes} bytes`);
		}

		const id = `${pluginId}\0${key}`;
		if (this.seen.has(id)) fail(`the key "${key}" of ${pluginId} appears twice`);
		this.seen.add(id);
		const count = (this.perPlugin.get(pluginId) ?? 0) + 1;
		if (count > LIMITS.storageKeysPerScope) fail(`${pluginId} has more than ${LIMITS.storageKeysPerScope} keys`);
		this.perPlugin.set(pluginId, count);

		this.rows.push({
			guildId: this.guildId,
			key,
			pluginId,
			scope: this.guildId,
			value,
		});
	}

	/** createMany payloads, in batches. */
	batches() {
		const out = [];
		for (let i = 0; i < this.rows.length; i += BATCH) out.push(this.rows.slice(i, i + BATCH));
		return out;
	}
}

module.exports = {
	ENTRY,
	PluginRows,
	exportLines,
	open,
	seal,
	sealingKey,
};

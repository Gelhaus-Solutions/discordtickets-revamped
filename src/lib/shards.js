/**
 * Sharding: which process owns which guild.
 *
 * Every guild lives on exactly one shard, and the rule that makes the rest of
 * the bot correct is that all work for a guild runs on the process holding that
 * shard: interactions and gateway events arrive there by themselves, durable
 * work is routed there by Temporal task queue (`src/temporal/shards.ts`), and an
 * HTTP request for the guild is forwarded there (`src/lib/shards-http.js`).
 * Everything that is per process today (the ticket counters, cooldowns, the
 * Keyv caches, rename budgets) is per guild in fact, so it stays consistent.
 *
 * Unsharded is the default and changes nothing: no `SHARD_COUNT`, or 1.
 */

/**
 * Discord's own rule: `(guild_id >> 22) % shard_count`.
 * Duplicated in `src/temporal/shards.ts`, which cannot import from here.
 *
 * @param {string} guildId
 * @param {number} count
 * @returns {number}
 */
function shardForGuild(guildId, count) {
	if (!(count > 1)) return 0;
	return Number((BigInt(guildId) >> 22n) % BigInt(count));
}

/**
 * Parse `0,1,4-6` into `[0, 1, 4, 5, 6]`.
 *
 * @param {string} value
 * @param {number} count
 * @returns {number[]}
 */
function parseShardIds(value, count) {
	const ids = new Set();
	for (const part of String(value ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
		const match = /^(\d+)(?:-(\d+))?$/.exec(part);
		if (!match) throw new Error(`"${part}" is not a shard id or a range like 0-3`);
		const from = Number(match[1]);
		const to = match[2] === undefined ? from : Number(match[2]);
		if (to < from) throw new Error(`"${part}" is a range that ends before it starts`);
		if (to >= count) throw new Error(`shard ${to} does not exist with SHARD_COUNT=${count}`);
		for (let id = from; id <= to; id++) ids.add(id);
	}
	return [...ids].sort((a, b) => a - b);
}

/**
 * Parse `0-3=http://bot-a:8169;4-7=http://bot-b:8169` into a map of shard id to
 * the base URL of the process holding it.
 *
 * @param {string} value
 * @param {number} count
 * @returns {Map<number, string>}
 */
function parsePeers(value, count) {
	const peers = new Map();
	for (const entry of String(value ?? '').split(';').map(s => s.trim()).filter(Boolean)) {
		const at = entry.indexOf('=');
		if (at < 1) throw new Error(`"${entry}" is not shards=url`);
		const url = entry.slice(at + 1).trim().replace(/\/+$/, '');
		if (!/^https?:\/\/[^\s/]+/.test(url)) throw new Error(`"${url}" is not an http(s) URL`);
		for (const id of parseShardIds(entry.slice(0, at), count)) {
			if (peers.has(id)) throw new Error(`shard ${id} is listed twice in SHARD_PEERS`);
			peers.set(id, url);
		}
	}
	return peers;
}

/**
 * @typedef {object} ShardConfig
 * @property {boolean} enabled more than one shard in total
 * @property {number} count total shards across every process
 * @property {number[]} ids the shards this process holds
 * @property {Map<number, string>} peers shard id to its process's HTTP address,
 *   for every shard but (usually) this process's own
 * @property {boolean} primary whether this process holds shard 0, and so runs
 *   what must happen once for the whole fleet
 */

/**
 * @param {Record<string, string | undefined>} [env]
 * @returns {ShardConfig}
 */
function loadShardConfig(env = process.env) {
	const raw = (env.SHARD_COUNT ?? '').trim();
	const count = raw === '' ? 1 : Number(raw);
	if (!Number.isInteger(count) || count < 1) throw new Error(`SHARD_COUNT must be a whole number of at least 1 (got "${raw}")`);
	if (count === 1) {
		return {
			count: 1,
			enabled: false,
			ids: [0],
			peers: new Map(),
			primary: true,
		};
	}
	const ids = parseShardIds(env.SHARD_IDS, count);
	if (ids.length === 0) throw new Error(`SHARD_IDS is required when SHARD_COUNT=${count}`);
	// One list can be shared by every process: what it says about our own
	// shards is not a peer.
	const peers = parsePeers(env.SHARD_PEERS, count);
	for (const id of ids) peers.delete(id);
	return {
		count,
		enabled: true,
		ids,
		peers,
		primary: ids.includes(0),
	};
}

/**
 * Where a guild is served from.
 *
 * `url` is null when the guild is not ours and no peer is configured for its
 * shard, which the caller must report rather than guess at.
 *
 * @param {ShardConfig} config
 * @param {string} guildId
 * @returns {{ local: boolean, shard: number, url: string | null }}
 */
function ownerOf(config, guildId) {
	const shard = shardForGuild(guildId, config.count);
	if (!config.enabled || config.ids.includes(shard)) {
		return {
			local: true,
			shard,
			url: null,
		};
	}
	return {
		local: false,
		shard,
		url: config.peers.get(shard) ?? null,
	};
}

/**
 * The distinct peer processes, one URL each, whatever shards they hold.
 *
 * @param {ShardConfig} config
 * @returns {string[]}
 */
function peerUrls(config) {
	return [...new Set(config.peers.values())];
}

module.exports = {
	loadShardConfig,
	ownerOf,
	parsePeers,
	parseShardIds,
	peerUrls,
	shardForGuild,
};

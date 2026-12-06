/**
 * The parts of the `api` object a permission unlocks.
 *
 * Each facet is built only when the plugin was granted its permission, so
 * "this plugin cannot send messages" is "there is no `api.discord.sendMessage`"
 * rather than a check somewhere inside it. Every method takes the server it
 * acts on explicitly and refuses anything outside it: a plugin that was handed a
 * channel id from another server gets a refusal, not a message.
 *
 * `bind()` returns the same facets with the server fixed, which is what a node's
 * `run` receives: it can only act where its run is.
 */

const {
	LIMITS,
	PluginError,
	SNOWFLAKE,
} = require('./constants');
const { PluginStorage } = require('./storage');

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

const guildOf = id => {
	if (!SNOWFLAKE.test(String(id ?? ''))) throw new PluginError('invalid_guild', 'guildId must be a Discord id');
	return String(id);
};

const snowflake = (value, what) => {
	if (!SNOWFLAKE.test(String(value ?? ''))) throw new PluginError('invalid_id', `${what} must be a Discord id`);
	return String(value);
};

/** Read a response body up to the cap, then stop. */
async function readCapped(response, cap) {
	if (!response.body) return '';
	const chunks = [];
	let size = 0;
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > cap) throw new PluginError('response_too_large', `A response may be up to ${cap} bytes`);
		chunks.push(Buffer.from(chunk));
	}
	return Buffer.concat(chunks).toString('utf8');
}

/**
 * @param {object} options
 * @param {import('../../client')} options.client
 * @param {{id: string, permissions: string[], hosts: string[]}} options.plugin
 * @param {typeof fetch} [options.fetchImpl] injectable, for tests
 */
function buildFacets({
	client, fetchImpl = globalThis.fetch, plugin,
}) {
	const has = permission => plugin.permissions.includes(permission);
	const facets = {};

	if (has('storage')) {
		const storage = new PluginStorage(() => client.prisma, plugin.id);
		facets.storage = Object.freeze({
			forGuild: guildId => storage.scope(guildOf(guildId)),
			global: storage.scope(null),
		});
	}

	if (has('tickets:read')) {
		facets.tickets = Object.freeze({
			/** A ticket's record, or null if there is none in this server. No text a member wrote. */
			async get(guildId, ticketId) {
				const id = guildOf(guildId);
				const row = await client.prisma.ticket.findFirst({
					select: {
						awaitingResponseFrom: true,
						categoryId: true,
						claimedById: true,
						closedAt: true,
						closedById: true,
						createdAt: true,
						createdById: true,
						guildId: true,
						id: true,
						number: true,
						open: true,
						priority: true,
					},
					where: {
						guildId: id,
						id: snowflake(ticketId, 'ticketId'),
					},
				});
				return row ? Object.freeze({ ...row }) : null;
			},
		});
	}

	const discord = {};
	if (has('discord:send')) {
		/** @returns {Promise<{ok: boolean, id?: string, reason?: string}>} */
		discord.sendMessage = async (guildId, channelId, content) => {
			const id = guildOf(guildId);
			const guild = client.guilds.cache.get(id);
			if (!guild) {
				return {
					ok: false,
					reason: 'unknown_guild',
				};
			}
			const channel = await guild.channels.fetch(snowflake(channelId, 'channelId')).catch(() => null);
			if (!channel || channel.guildId !== id || !channel.isTextBased?.()) {
				return {
					ok: false,
					reason: 'unknown_channel',
				};
			}
			const text = String(content ?? '').slice(0, 2000);
			if (!text) {
				return {
					ok: false,
					reason: 'empty',
				};
			}
			try {
				// No mentions at all: a plugin that wants to ping someone is a plugin
				// that can mass-ping, and the permission says "send", not "notify".
				const sent = await channel.send({
					allowedMentions: { parse: [] },
					content: text,
				});
				return {
					id: sent.id,
					ok: true,
				};
			} catch (error) {
				return {
					ok: false,
					reason: error?.code === 50013 ? 'missing_permissions' : 'failed',
				};
			}
		};
	}
	if (has('discord:roles')) {
		const change = fn => async (guildId, userId, roleId) => {
			const {
				addRole, removeRole,
			} = require('../automations/discord');
			return (fn === 'add' ? addRole : removeRole)(client, {
				guildId: guildOf(guildId),
				reason: `Plugin ${plugin.id}`,
				roleId: snowflake(roleId, 'roleId'),
				userId: snowflake(userId, 'userId'),
			});
		};
		discord.addRole = change('add');
		discord.removeRole = change('remove');
	}
	if (Object.keys(discord).length) facets.discord = Object.freeze(discord);

	if (has('http')) {
		facets.http = Object.freeze({
			/**
			 * An HTTPS request to a host in the manifest. Redirects are not followed:
			 * one could leave the list.
			 *
			 * @returns {Promise<{ok: boolean, status: number, headers: object, body: string}>}
			 */
			async fetch(url, init = {}) {
				let target;
				try {
					target = new URL(String(url));
				} catch {
					throw new PluginError('invalid_url', 'That is not a URL');
				}
				if (target.protocol !== 'https:' || target.username || target.password) throw new PluginError('invalid_url', 'Only plain https:// URLs are allowed');
				if (!plugin.hosts.includes(target.hostname)) throw new PluginError('host_not_allowed', `${target.hostname} is not in this plugin's manifest`);

				const method = String(init.method ?? 'GET').toUpperCase();
				if (!METHODS.includes(method)) throw new PluginError('invalid_method', `method must be one of ${METHODS.join(', ')}`);
				if (init.body !== undefined && (typeof init.body !== 'string' || init.body.length > 64 * 1024)) throw new PluginError('invalid_body', 'body must be text of up to 64 KB');

				const response = await fetchImpl(target, {
					body: init.body,
					headers: init.headers,
					method,
					redirect: 'manual',
					signal: AbortSignal.timeout(LIMITS.httpMs),
				});
				return {
					body: await readCapped(response, LIMITS.httpBytes),
					headers: Object.fromEntries(response.headers),
					ok: response.ok,
					status: response.status,
				};
			},
		});
	}

	return facets;
}

/**
 * The facets with the server fixed: `storage` becomes that server's store, and
 * the rest drop their `guildId` argument.
 */
function bind(facets, guildId) {
	const bound = {};
	if (facets.storage) bound.storage = facets.storage.forGuild(guildId);
	if (facets.tickets) bound.tickets = Object.freeze({ get: ticketId => facets.tickets.get(guildId, ticketId) });
	if (facets.discord) {
		const d = facets.discord;
		bound.discord = Object.freeze({
			...(d.sendMessage ? { sendMessage: (channelId, content) => d.sendMessage(guildId, channelId, content) } : {}),
			...(d.addRole ? {
				addRole: (userId, roleId) => d.addRole(guildId, userId, roleId),
				removeRole: (userId, roleId) => d.removeRole(guildId, userId, roleId),
			} : {}),
		});
	}
	if (facets.http) bound.http = facets.http;
	return bound;
}

module.exports = {
	bind,
	buildFacets,
};

/**
 * Version, limits and the permission catalogue shared by every plugin module.
 *
 * A note on vocabulary: a **plugin** is a folder the operator installs, a
 * **node** is an automation step it adds, and an **event** is something the bot
 * tells it about. Everything a plugin does to a server goes through the
 * automation system's own contracts (nodes, triggers, run contexts), so a plugin
 * node behaves like a built-in one in the editor, the validator, the run log and
 * a run parked on a wait.
 */

const { isPublicBot } = require('../automations/errors');

/**
 * The contract version a manifest's `apiVersion` must equal.
 *
 * Bumped only for a change that breaks an existing plugin. Additions (a new
 * permission, a new event) do not bump it: a plugin asks for what it needs, so a
 * plugin written before the addition cannot be affected by it.
 */
const PLUGIN_API_VERSION = 1;

/** A plugin id is also its folder name, its config key and part of every node type. */
const PLUGIN_ID = /^[a-z][a-z0-9-]{1,31}$/;

/** The last segment of a node type. camelCase, like the built-in ones. */
const NODE_NAME = /^[a-z][A-Za-z0-9]{0,39}$/;

const SNOWFLAKE = /^\d{15,20}$/;

/**
 * What a plugin may be granted.
 *
 * A permission decides which parts of the `api` object a plugin receives, and
 * which fields an event carries. It is consent and audit rather than a sandbox:
 * a plugin runs in the bot's process, so code that is determined to can still
 * `require('fs')`. The operator decides whether to trust the code; the
 * permission list is what they read to decide.
 */
const PERMISSIONS = {
	'discord:roles': 'Add and remove roles on members, with the bot\'s own permissions.',
	'discord:send': 'Send plain messages to channels in the servers the bot is in.',
	'events:members': 'Hear about members joining, leaving and changing roles.',
	'events:messages': 'Hear that a message was posted, who posted it and where. Not what it said.',
	'events:tickets': 'Hear about tickets being created, claimed, closed and so on.',
	http: 'Make HTTPS requests to the hosts listed in the plugin\'s manifest.',
	'messages:content': 'Read the text of the messages it hears about. Needs events:messages.',
	storage: 'Keep its own data, per server and global, in the bot\'s database.',
	'tickets:read': 'Read ticket records: who opened, claimed and closed them, and when.',
};

/** Which permission each bot event needs. Events not listed are not offered to plugins. */
const EVENT_PERMISSIONS = {
	'bot.command': 'events:messages',
	'member.joined': 'events:members',
	'member.left': 'events:members',
	'member.roleAdded': 'events:members',
	'member.roleRemoved': 'events:members',
	'message.created': 'events:messages',
	'ticket.claimed': 'events:tickets',
	'ticket.closeRequested': 'events:tickets',
	'ticket.closed': 'events:tickets',
	'ticket.created': 'events:tickets',
	'ticket.feedback': 'events:tickets',
	'ticket.memberAdded': 'events:tickets',
	'ticket.moved': 'events:tickets',
	'ticket.priorityChanged': 'events:tickets',
	'ticket.released': 'events:tickets',
	'ticket.reopened': 'events:tickets',
	'ticket.stale': 'events:tickets',
};

/**
 * The fields of a trigger payload a plugin is shown. An allowlist: a payload
 * also carries a live interaction and, for a message, its text, and neither
 * leaves the bot by accident.
 */
const EVENT_FIELDS = [
	'categoryId',
	'channelId',
	'guildId',
	'isBot',
	'isSelf',
	'messageId',
	'priority',
	'rating',
	'roleId',
	'ticketId',
	'userId',
];

/** Fields that need `messages:content`. */
const CONTENT_FIELDS = ['content', 'embedText'];

/**
 * Plugin guard rails. Like the automation limits, the public values are fair
 * use and the private ones only keep a faulty plugin from stalling the bot.
 */
const PUBLIC_PLUGIN_LIMITS = {
	activateMs: 10_000,
	deactivateMs: 5_000,
	eventMs: 5_000,
	httpBytes: 1024 * 1024,
	httpMs: 10_000,
	nodesPerPlugin: 50,
	runMs: 5_000,
	storageKeyLength: 128,
	storageKeysPerScope: 1000,
	storageValueBytes: 64 * 1024,
	varLength: 1000,
	varsPerRun: 20,
};

const PRIVATE_PLUGIN_LIMITS = {
	...PUBLIC_PLUGIN_LIMITS,
	runMs: 30_000,
	storageKeysPerScope: 100_000,
	storageValueBytes: 1024 * 1024,
};

const limits = () => (isPublicBot() ? PUBLIC_PLUGIN_LIMITS : PRIVATE_PLUGIN_LIMITS);

/** Read at use, so a test or a late-loaded environment sees the right set. */
const LIMITS = new Proxy({}, {
	get: (_, key) => limits()[key],
	getOwnPropertyDescriptor: (_, key) => ({
		configurable: true,
		enumerable: true,
		value: limits()[key],
	}),
	has: (_, key) => key in PUBLIC_PLUGIN_LIMITS,
	ownKeys: () => Reflect.ownKeys(PUBLIC_PLUGIN_LIMITS),
});

/** A fault with a machine code, so a run log and a status line can name it. */
class PluginError extends Error {
	constructor(code, message) {
		super(message ?? code);
		this.name = 'PluginError';
		this.code = code;
	}
}

module.exports = {
	CONTENT_FIELDS,
	EVENT_FIELDS,
	EVENT_PERMISSIONS,
	LIMITS,
	NODE_NAME,
	PERMISSIONS,
	PLUGIN_API_VERSION,
	PLUGIN_ID,
	PRIVATE_PLUGIN_LIMITS,
	PUBLIC_PLUGIN_LIMITS,
	PluginError,
	SNOWFLAKE,
};

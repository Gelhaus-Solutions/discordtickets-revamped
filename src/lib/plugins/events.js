/**
 * What plugins hear about.
 *
 * The bot already announces everything an automation can trigger on through
 * `automations/dispatcher.js#emit`. Plugins listen on the same stream rather
 * than on a second set of hooks, so there is one list of events to keep honest.
 *
 * Plugins get a copy of the payload cut down to ids (`EVENT_FIELDS`), never the
 * payload itself: it carries a live interaction, and for a message the text,
 * which is only handed over with `messages:content`.
 *
 * A handler is never awaited by the bot and never throws into it, the same
 * posture as `emit`: a plugin misbehaving must not break the thing that
 * happened.
 */

const {
	CONTENT_FIELDS,
	EVENT_FIELDS,
	EVENT_PERMISSIONS,
	LIMITS,
	PluginError,
} = require('./constants');
const { withTimeout } = require('./nodes');

/** Events that carry message text. */
const MESSAGE_EVENTS = ['message.created', 'bot.command'];

/** The event a trigger type announces: `trigger.ticket.created` is `ticket.created`. */
const eventName = triggerType => (String(triggerType).startsWith('trigger.') ? String(triggerType).slice(8) : null);

class EventBus {
	/** @param {object} log a leekslazylogger-shaped object */
	constructor(log) {
		this.log = log;
		/** event name -> Set<{pluginId, handler, content}> */
		this.subscribers = new Map();
		/** pluginId + event -> when a fault was last logged, so a loop is one line a minute */
		this.logged = new Map();
	}

	/**
	 * @param {{id: string, permissions: string[]}} plugin
	 * @returns {() => void} unsubscribe
	 */
	subscribe(plugin, event, handler) {
		const needed = EVENT_PERMISSIONS[event];
		if (!needed) throw new PluginError('unknown_event', `"${event}" is not an event plugins can hear`);
		if (!plugin.permissions.includes(needed)) throw new PluginError('permission_denied', `"${event}" needs the ${needed} permission`);
		if (typeof handler !== 'function') throw new PluginError('invalid_handler', 'handler must be a function');

		const entry = {
			content: plugin.permissions.includes('messages:content') && MESSAGE_EVENTS.includes(event),
			handler,
			pluginId: plugin.id,
		};
		if (!this.subscribers.has(event)) this.subscribers.set(event, new Set());
		this.subscribers.get(event).add(entry);
		return () => this.subscribers.get(event)?.delete(entry);
	}

	removePlugin(pluginId) {
		for (const set of this.subscribers.values()) for (const entry of [...set]) if (entry.pluginId === pluginId) set.delete(entry);
	}

	/**
	 * Hand an event to everyone who subscribed. Synchronous up to the point the
	 * handlers are scheduled, so the caller's hot path costs one Map lookup per
	 * trigger type when nobody listens.
	 *
	 * @param {string|string[]} triggerTypes
	 * @param {object} payload
	 * @returns {Promise<void>[]} one per handler, never rejecting; for tests
	 */
	dispatch(triggerTypes, payload) {
		const pending = [];
		for (const type of Array.isArray(triggerTypes) ? triggerTypes : [triggerTypes]) {
			const name = eventName(type);
			const set = name && this.subscribers.get(name);
			if (!set?.size) continue;

			const view = {};
			for (const field of EVENT_FIELDS) if (payload?.[field] !== undefined) view[field] = payload[field];
			for (const entry of set) {
				const event = {
					...view,
					name,
				};
				if (entry.content) for (const field of CONTENT_FIELDS) if (payload?.[field] !== undefined) event[field] = payload[field];
				pending.push(
					Promise.resolve()
						.then(() => withTimeout(Promise.resolve(entry.handler(Object.freeze(event))), LIMITS.eventMs, 'plugin_event_timeout'))
						.catch(error => this.fault(entry.pluginId, name, error)),
				);
			}
		}
		return pending;
	}

	fault(pluginId, name, error) {
		const key = `${pluginId}:${name}`;
		const now = Date.now();
		if (now - (this.logged.get(key) ?? 0) < 60_000) return;
		this.logged.set(key, now);
		this.log?.warn?.('Plugin %s failed on %s: %s', pluginId, name, error?.message ?? error);
	}
}

module.exports = {
	EventBus,
	eventName,
};

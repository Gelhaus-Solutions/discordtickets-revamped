# Plugins

A plugin adds automation steps and reacts to bot events with code. It is
installed by whoever runs the bot, never by a server admin, and its steps then
appear in every server's automation editor next to the built-in ones.

Anything that needs only existing triggers, conditions and actions is better
built as an automation. Write a plugin when a step needs code of its own: a call
to another service, a calculation, a check against a database.

## Installing

Put the plugin's folder in `plugins/` in the data directory, then list it in
`config.yml` with the permissions you grant it:

```yaml
plugins:
  weather:
    permissions: [http, storage]
    config:
      units: metric
```

Restart the bot. A folder that is not listed is never loaded. A plugin that asks
for a permission the entry does not grant is refused, and the log says which.
`enabled: false` keeps an entry without loading the plugin.

A plugin runs inside the bot's process with the bot's access. Permissions decide
which parts of the API it is handed, and what an event carries. They are not a
sandbox: install only code you have read or trust.

## A plugin

```
plugins/weather/
  plugin.json
  index.js
```

`plugin.json`:

```json
{
  "id": "weather",
  "name": "Weather",
  "version": "1.0.0",
  "apiVersion": 1,
  "permissions": ["http", "storage"],
  "hosts": ["api.weather.example"]
}
```

| Field | |
| --- | --- |
| `id` | Lowercase letters, digits and hyphens, 2 to 32, starting with a letter. Must equal the folder name. |
| `name`, `version` | A name (up to 80 characters) and a semantic version. |
| `apiVersion` | Must be `1`. A bot offering another version refuses the plugin. |
| `main` | Entry file inside the folder. Default `index.js`. |
| `permissions` | What it asks for. See [Permissions](#permissions). |
| `hosts` | Hostnames `api.http` may reach. Required with `http`, otherwise not allowed. |
| `description` | Optional, up to 300 characters. |

`index.js`:

```js
exports.activate = api => {
	api.nodes.register({
		name: 'forecast',
		category: 'action',
		label: 'Post the forecast',
		needs: ['guild'],
		params: [{ key: 'city', label: 'City', type: 'text', required: true }],
		async run(params, ctx) {
			const res = await api.http.fetch(`https://api.weather.example/v1?q=${encodeURIComponent(params.city)}`);
			if (!res.ok) return { status: 'skip', reason: `http_${res.status}` };
			ctx.setVar('temperature', JSON.parse(res.body).temp);
		},
	});
};

exports.deactivate = () => {};
```

A later step in the same automation can then use `{weather_temperature}`.

## Lifecycle

1. The manifest is read and checked, and its permissions compared with the grant.
2. The entry file is loaded and `activate(api)` is called, with 10 seconds to
   finish. Register nodes and subscribe to events here.
3. The plugin is active. If `activate` throws, everything it registered is
   removed and the other plugins and the bot carry on.
4. On shutdown `deactivate()` is called (5 seconds), then everything the plugin
   registered is removed, then the functions passed to `api.onDeactivate` run, last
   registered first.

There is no reload: restart the bot to change a plugin.

If a plugin is removed or fails, automations that use its steps stay saved. A
run reaching one of those steps fails that branch with `unknown_type` in the run
log, and the editor refuses to save the automation until the step is deleted.

## `api`

| | Needs | |
| --- | --- | --- |
| `api.apiVersion`, `api.plugin` | | `{ id, name, version, permissions }` |
| `api.config` | | The entry's `config`, frozen. |
| `api.log` | | `debug`, `info`, `warn`, `error`, prefixed with the plugin id. |
| `api.runtime` | | `primary`: true on exactly one process, for work that must happen once. `shardIds`: the shards this process holds, or `null`. `public`: whether this is a public bot. |
| `api.nodes.register(decl)` | | Adds a [node](#nodes). Returns its type id. |
| `api.triggers.fire(name, payload)` | | Starts the automations using one of the plugin's own triggers. |
| `api.on(event, handler)` | `events:*` | Subscribes to a bot [event](#events). Returns an unsubscribe function. |
| `api.onDeactivate(fn)` | | Runs `fn` when the plugin stops. |
| `api.storage` | `storage` | [Data](#storage). |
| `api.tickets.get(guildId, ticketId)` | `tickets:read` | A ticket's record: ids, number, open, priority, who claimed and closed it, and when. No text a member wrote. |
| `api.discord.sendMessage(guildId, channelId, text)` | `discord:send` | Sends plain text, with no mentions, to a channel of that server. Returns `{ ok, id }` or `{ ok: false, reason }`. |
| `api.discord.addRole`, `removeRole(guildId, userId, roleId)` | `discord:roles` | With the bot's own permissions and the same checks the role steps make. |
| `api.http.fetch(url, init)` | `http` | HTTPS only, to the manifest's `hosts`. Redirects are not followed. 10 seconds, 1 MB. Returns `{ ok, status, headers, body }`. |

A method for a permission the plugin was not granted does not exist.

## Nodes

`api.nodes.register` takes the same shape as the built-in catalogue:

| | |
| --- | --- |
| `name` | camelCase. The type becomes `<category>.plugin.<id>.<name>`. |
| `category` | `trigger`, `condition` or `action`. |
| `label`, `description` | Shown in the editor. |
| `params` | Fields of type `text`, `textarea`, `number`, `boolean`, `select` (with `options`), `duration`, `url`, `channel`, `channels`, `role`, `roles`, `user`, `emoji` or `priority`. Each has `key`, `label` and optionally `required`, `default`, `min`, `max`, `maxLength`, `help`. The editor builds the form from these and the bot validates saves against them. |
| `outputs` | Handle names, up to 5. `['out']` by default, `['true', 'false']` for a condition. |
| `needs` | Capabilities the step cannot run without: `guild`, `actor`, `member`, `ticket`, `ticketChannel`, `channel`, `message`. An automation that cannot supply them is refused at save. |
| `provides` | Triggers only: what a run started by it holds. `guild` is always included. |
| `validate(params, push, path)` | Optional rules across several fields. `push(path, code, message)` reports a problem. |
| `match(params, payload)` | Triggers only. Returns `true` when an automation's parameters fit what `fire` carried. `payload.data` is what the plugin passed. |
| `run(params, ctx)` | Conditions and actions. |
| `onError` | `'continue'` to carry on after a failure. Default stops that branch. |

`run` may return nothing, a boolean (conditions), or `{ handle, status, reason }`:
`handle` is one of the node's outputs, `status` is `ok`, `skip` or `stop`, and
`reason` (up to 100 characters) is written to the run log. Throw for a fault,
return a `skip` for an outcome that is not one. It has 5 seconds (30 on a private
bot). During a test run an action is not called; a condition is.

`ctx` holds `guildId`, `ticketId`, `channelId`, `messageId`, `actorId`, `runId`,
`automationKey`, `dryRun`, `vars` (a read-only copy), the granted facets for this
server (`storage`, `tickets`, `discord`, `http`, with the server already fixed),
`render(text)` to fill in `{name}`, `{num}` and the run's variables, and
`setVar(name, value)`. A variable is published as `{<id>_<name>}`, with hyphens in
the id written as underscores, and is a string of up to 1000 characters.

### Triggers

A plugin starts automations with `api.triggers.fire('name', payload)` for a
trigger it registered. `payload` takes `guildId` (required), `userId`,
`channelId`, `ticketId`, `messageId` (Discord ids; anything else is dropped),
`vars` (strings, as above) and `data` (anything JSON, passed to `match` only).
A plugin cannot fire a built-in trigger.

## Events

`api.on('ticket.created', event => { ... })`. The handler receives a frozen
object with `name`, `guildId` and whichever of `userId`, `channelId`,
`messageId`, `ticketId`, `categoryId`, `roleId`, `priority`, `rating`, `isBot`
and `isSelf` the event has. It runs after the event, is never awaited by the bot,
and a handler that throws or takes more than 5 seconds is logged and ignored.

| Permission | Events |
| --- | --- |
| `events:tickets` | `ticket.created`, `claimed`, `released`, `closeRequested`, `closed`, `reopened`, `stale`, `feedback`, `priorityChanged`, `moved`, `memberAdded` |
| `events:members` | `member.joined`, `left`, `roleAdded`, `roleRemoved` |
| `events:messages` | `message.created`, `bot.command` |

With `messages:content` as well, message events also carry `content` and
`embedText`.

## Storage

`api.storage.forGuild(guildId)` and `api.storage.global` each give
`get(key)`, `set(key, value)`, `delete(key)` and `keys(prefix)`. Values are JSON.
Keys use letters, digits and `_ . : / -`, up to 128 characters.

Data lives in the bot's database, not in memory, so every process sees it. A
server's data is deleted with the server. A plugin only reaches its own data.
A server export carries it encrypted with the bot's `ENCRYPTION_KEY`, so the
server's admins can neither read nor change it; importing on a bot with another
key leaves it out.

Limits: 64 KB per value and 1000 keys per server on a public bot; 1 MB and
100,000 on a private one.

## Permissions

| Permission | Grants |
| --- | --- |
| `storage` | `api.storage` |
| `tickets:read` | `api.tickets` |
| `discord:send` | `api.discord.sendMessage` |
| `discord:roles` | `api.discord.addRole`, `removeRole` |
| `http` | `api.http`, to the manifest's `hosts` |
| `events:tickets`, `events:members`, `events:messages` | Those events |
| `messages:content` | The text of the messages it hears about. Needs `events:messages`. |

## Running several processes

Every process loads every plugin: a server's events and automation runs happen on
the process holding its shard, and a run resumed after a wait may be placed on
any. Do not keep state in the process. Use `api.storage`, and use
`api.runtime.primary` for anything that must happen once for the whole bot.

## Status

`GET /api/admin/plugins` lists each plugin with its status (`active`, `refused`,
`failed`, `missing`, `not_enabled`, `stopped`), version, permissions, nodes and,
when it did not load, why. It answers only for the ids in `SUPER`.

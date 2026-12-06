/**
 * Checks the importers for other ticket bots (`src/lib/importers`).
 *
 * No database, no network and no worker thread: the exports are built in
 * memory, the manager runs against a fake client, and the encryption the
 * worker would do is stubbed. What is under test is that the two formats read
 * into the right tickets, that snowflakes survive Go's bare-number JSON, that
 * nothing from a file reaches a payload unchecked, and that the import adds to
 * a guild, skips what it already holds and renumbers on a clash.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const archiver = require('archiver');

const src = path.join(__dirname, '..', 'src', 'lib');
const { parseLossless } = require(path.join(src, 'importers', 'lossless-json'));
const ticketsbot = require(path.join(src, 'importers', 'ticketsbot'));
const dce = require(path.join(src, 'importers', 'discordchatexporter'));
const {
	buildTicketCreate, cleanEmbed, messageBody,
} = require(path.join(src, 'importers', 'payload'));
const {
	SOURCES, isForeignSource,
} = require(path.join(src, 'importers'));
// The manager loads the compiled Temporal layer, which `npm run temporal.build`
// writes to `dist/` and which nothing here calls. Without a build, stand in for it.
const temporalPath = path.join(src, 'temporal.js');
try {
	require(temporalPath);
} catch {
	require.cache[temporalPath] = {
		exports: {},
		filename: temporalPath,
		id: temporalPath,
		loaded: true,
	};
}
const TicketManager = require(path.join(src, 'tickets', 'manager'));
const { pools } = require(path.join(src, 'threads'));

let pass = 0;
const t = async (name, fn) => {
	try {
		await fn();
		pass++;
		console.log('  ok  ', name);
	} catch (e) {
		console.log('  FAIL', name, '\n       ', e.message);
		process.exitCode = 1;
	}
};

const entry = (file, content) => {
	const buffer = Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
	return {
		path: file,
		read: async () => buffer,
		size: buffer.length,
	};
};
const encrypt = value => `enc:${value}`;
const decode = value => JSON.parse(value.slice('enc:'.length));

// 1234567890123456789 does not survive a JSON.parse; Go writes ids this way.
const CHANNEL = '1234567890123456789';
const USER = '987654321098765432';
const STAFF = '876543210987654321';
const BOT = '765432109876543210';

const ticketsRaw = `{
	"guild_id": "111222333444555666",
	"panels": [{"panel_id": 7, "title": "Support", "content": "Ask us", "category_id": "555", "emoji_name": "🛟", "emoji_id": null}],
	"tickets": [
		{"id": 1, "guild_id": 111222333444555666, "channel_id": ${CHANNEL}, "user_id": ${USER}, "open": false,
		 "open_time": "2024-03-01T10:00:00Z", "close_time": "2024-03-01T12:00:00Z", "panel_id": 7, "welcome_message_id": 1234567890123456000},
		{"id": 2, "channel_id": 1234567890123456790, "user_id": ${USER}, "open": true, "open_time": "2024-03-02T10:00:00Z", "close_time": null, "panel_id": null},
		{"id": 3, "channel_id": null, "user_id": ${USER}, "open": false, "open_time": "2024-03-03T10:00:00Z"}
	],
	"ticket_claims": [{"ticket_id": 1, "data": ${STAFF}}],
	"close_reasons": [{"ticket_id": 1, "data": {"reason": "solved", "closed_by": "${STAFF}"}}],
	"service_ratings": [{"ticket_id": 1, "data": 4}],
	"first_response_times": [{"ticket_id": 1, "user_id": "${STAFF}", "response_time": 90000000000}]
}`;

// A string, because 1234567890123456001 in JavaScript source is already rounded.
const v2 = `{
	"entities": {"users": {"${USER}": {"avatar": "abc", "bot": false, "id": ${USER}, "username": "alice"}}},
	"messages": [
		{"attachments": [{"filename": "a.png", "id": "9", "size": 10, "url": "https://cdn.example/a.png"}], "author": ${USER}, "content": "hi", "id": 1234567890123456001, "timestamp": "2024-03-01T10:00:05Z"},
		{"author": ${STAFF}, "content": "hello", "embeds": [{"title": "t", "url": "javascript:alert(1)"}], "id": 1234567890123456002, "timestamp": "2024-03-01T10:01:30Z"}
	],
	"version": 2
}`;
const v1 = [
	{
		author: {
			avatar: '',
			bot: false,
			id: USER,
			username: 'alice',
		},
		content: 'old',
		id: '1234567890123456010',
		timestamp: '2024-03-02T10:00:05Z',
	},
];

const dceChannel = (id, messages) => ({
	channel: {
		id: String(id),
		name: 'ticket-0001',
	},
	guild: {
		id: '1',
		name: 'G',
	},
	messages,
});
const dceMessage = (id, author, time, extra = {}) => ({
	attachments: [],
	author: {
		id: author,
		isBot: author === BOT,
		name: `u${author.slice(-3)}`,
	},
	content: `m${id}`,
	embeds: [],
	id: String(id),
	timestamp: time,
	type: 'Default',
	...extra,
});

(async () => {
	await t('large integers keep every digit, small ones stay numbers', () => {
		const parsed = parseLossless('{"a": 1234567890123456789, "b": 5, "c": "9", "d": [987654321098765432], "e": 1.5}');
		assert.strictEqual(parsed.a, '1234567890123456789');
		assert.strictEqual(parsed.b, 5);
		assert.strictEqual(parsed.c, '9');
		assert.deepStrictEqual(parsed.d, ['987654321098765432']);
		assert.strictEqual(parsed.e, 1.5);
	});

	await t('the Tickets export reads into closed tickets with their claim, reason, rating and messages', async () => {
		const archive = await ticketsbot.read([
			entry('data.json', ticketsRaw),
			entry('transcripts/1.json', v2),
			entry('transcripts/2.json', v1),
		]);
		assert.strictEqual(archive.tickets.length, 2, 'the ticket with no channel id is left out');
		const [one, two] = archive.tickets;
		assert.strictEqual(one.channelId, CHANNEL);
		assert.strictEqual(one.createdById, USER);
		assert.strictEqual(one.claimedById, STAFF);
		assert.strictEqual(one.closedById, STAFF);
		assert.strictEqual(one.closedReason, 'solved');
		assert.strictEqual(one.rating, 4);
		assert.strictEqual(one.categoryKey, '7');
		assert.strictEqual(one.closedAt.toISOString(), '2024-03-01T12:00:00.000Z');
		assert.strictEqual(one.firstResponseAt.toISOString(), '2024-03-01T10:01:30.000Z');
		assert.deepStrictEqual(one.messages.map(m => m.id), ['1234567890123456001', '1234567890123456002']);
		assert.deepStrictEqual(one.messages.map(m => m.authorId), [USER, STAFF]);
		assert.strictEqual(one.users.find(u => u.id === USER).username, 'alice');
		assert.strictEqual(one.users.find(u => u.id === USER).avatar, 'abc');
		// Still open in the source: imported closed, at its last message.
		assert.strictEqual(two.channelId, '1234567890123456790');
		assert.strictEqual(two.closedAt.toISOString(), '2024-03-02T10:00:05.000Z');
		assert.strictEqual(two.users[0].avatar, null, 'an empty avatar is no avatar');
		assert.deepStrictEqual(archive.categories, [{
			description: 'Ask us',
			discordCategory: '555',
			emoji: '🛟',
			key: '7',
			name: 'Support',
		}]);
		assert.ok(archive.warnings.some(w => /1 tickets have no channel id/.test(w)));
	});

	await t('a Tickets export without transcripts imports the tickets and says so', async () => {
		const archive = await ticketsbot.read([entry('data.json', ticketsRaw)]);
		assert.strictEqual(archive.tickets.length, 2);
		assert.deepStrictEqual(archive.tickets[0].messages, []);
		assert.ok(archive.warnings.some(w => /no transcripts/.test(w)));
	});

	await t('a Tickets export refuses what is not one, and two servers mixed', async () => {
		await assert.rejects(ticketsbot.read([entry('transcripts/1.json', v2)]), /no data\.json/);
		await assert.rejects(ticketsbot.read([
			entry('data.json', ticketsRaw),
			entry('guild_id.txt', '999'),
		]), /different servers/);
		await ticketsbot.read([entry('data.json', ticketsRaw), entry('guild_id.txt', '111222333444555666')]);
		await assert.rejects(ticketsbot.read([entry('data.json', '[]')]), /not a Tickets data export/);
	});

	await t('a transcript that cannot be read costs its messages, not the import', async () => {
		const archive = await ticketsbot.read([
			entry('data.json', ticketsRaw),
			entry('transcripts/1.json', '{not json'),
			entry('transcripts/2.json', v1),
		]);
		assert.strictEqual(archive.tickets.length, 2);
		assert.deepStrictEqual(archive.tickets[0].messages, []);
		assert.ok(archive.warnings.some(w => /1 transcripts could not be read/.test(w)));
	});

	await t('transcript names that are not a ticket number are never read', async () => {
		const archive = await ticketsbot.read([
			entry('data.json', ticketsRaw),
			entry('transcripts/../1.json', v2),
			entry('x/transcripts/1.json', v2),
		]);
		assert.deepStrictEqual(archive.tickets[0].messages, []);
	});

	await t('DiscordChatExporter channels become tickets, creator being the first human', async () => {
		const archive = await dce.read([
			entry('a-1.json', dceChannel('222', [
				dceMessage(1, BOT, '2024-05-01T10:00:00.000+00:00'),
				dceMessage(2, USER, '2024-05-01T10:01:00.000+00:00', {
					attachments: [{
						fileName: 'x.txt',
						id: '5',
						url: 'https://cdn.example/x.txt',
					}],
					embeds: [{
						color: '#ff0000',
						fields: [{
							isInline: true,
							name: 'n',
							value: 'v',
						}],
						title: 'T',
					}],
				}),
				dceMessage(3, STAFF, '2024-05-01T10:05:00.000+00:00'),
				dceMessage(4, STAFF, '2024-05-01T10:06:00.000+00:00', { type: 'ChannelPinnedMessage' }),
			])),
			entry('b-1.json', dceChannel('111', [dceMessage(9, USER, '2024-04-01T10:00:00.000+00:00')])),
			entry('empty.json', dceChannel('333', [])),
			entry('junk.json', '{"a": 1}'),
			entry('broken.json', '{'),
			entry('logo.png', 'x'),
		]);
		assert.deepStrictEqual(archive.tickets.map(x => x.channelId), ['111', '222'], 'oldest first');
		assert.deepStrictEqual(archive.tickets.map(x => x.sourceNumber), [1, 2]);
		const second = archive.tickets[1];
		assert.strictEqual(second.createdById, USER);
		assert.strictEqual(second.messages.length, 3, 'a pin notice is not a message');
		assert.strictEqual(second.closedAt.toISOString(), '2024-05-01T10:05:00.000Z');
		assert.strictEqual(second.messages[1].embeds[0].color, 0xff0000);
		assert.strictEqual(second.users.find(u => u.id === BOT).bot, true);
		assert.ok(archive.warnings.some(w => /2 JSON files were not/.test(w)));
		assert.ok(archive.warnings.some(w => /1 channels had no messages/.test(w)));
		await assert.rejects(dce.read([entry('junk.json', '{}')]), /No DiscordChatExporter channel files/);
	});

	await t('a payload is rebuilt from known columns, with the relations connected', async () => {
		const [archive] = [await ticketsbot.read([entry('data.json', ticketsRaw), entry('transcripts/1.json', v2)])];
		const [data, messages] = buildTicketCreate(archive.tickets[0], {
			categoryId: 12,
			encrypt,
			guildId: 'G',
			number: 41,
		});
		assert.strictEqual(data.id, CHANNEL);
		assert.strictEqual(data.number, 41);
		assert.strictEqual(data.open, false);
		assert.deepStrictEqual(data.category, { connect: { id: 12 } });
		assert.deepStrictEqual(data.guild, { connect: { id: 'G' } });
		assert.strictEqual(data.createdBy.connectOrCreate.where.id, USER);
		assert.strictEqual(data.claimedBy.connectOrCreate.where.id, STAFF);
		assert.strictEqual(data.closedReason, 'enc:solved');
		assert.strictEqual(data.feedback.create.rating, 4);
		assert.strictEqual(data.messageCount, 2);
		assert.strictEqual(data.lastMessageAt, '2024-03-01T10:01:30.000Z');
		assert.strictEqual(data.openingMessageId, '1234567890123456000');
		assert.deepStrictEqual(data.archivedUsers.create.map(u => u.userId).sort(), [STAFF, USER].sort());
		assert.strictEqual(data.archivedUsers.create.find(u => u.userId === USER).username, 'enc:alice');
		assert.strictEqual(data.archivedUsers.create.find(u => u.userId === STAFF).username, null, 'an author the export never described still gets a row');
		assert.strictEqual(messages.length, 2);
		assert.ok(messages.every(m => m.ticketId === CHANNEL && m.content.startsWith('enc:')));
		assert.strictEqual(decode(messages[0].content).content, 'hi');
		assert.strictEqual(decode(messages[0].content).attachments[0].name, 'a.png');
		// Nothing outside the columns this builds.
		for (const key of Object.keys(data)) {
			assert.ok(['archivedUsers', 'category', 'claimedBy', 'closedAt', 'closedBy', 'closedReason', 'createdAt', 'createdBy', 'feedback', 'firstResponseAt', 'guild', 'id', 'lastMessageAt', 'messageCount', 'number', 'open', 'openingMessageId'].includes(key), `unexpected ${key}`);
		}
	});

	await t('links that are not web links never reach a transcript', () => {
		const body = JSON.parse(messageBody({
			attachments: [
				{
					filename: 'ok.png',
					url: 'https://cdn.example/ok.png',
				},
				{
					filename: 'bad',
					url: 'javascript:alert(1)',
				},
				{
					filename: 'local',
					url: 'media/a.png',
				},
			],
			content: 'x',
			embeds: [{
				author: {
					iconUrl: 'data:image/png;base64,AA',
					name: 'a',
					url: 'javascript:1',
				},
				description: 'd',
				image: { url: 'file:///etc/passwd' },
				onclick: 'x',
				url: 'http://ok.example',
			}],
		}));
		assert.deepStrictEqual(body.attachments.map(a => a.name), ['ok.png']);
		assert.strictEqual(body.embeds[0].url, 'http://ok.example');
		assert.strictEqual(body.embeds[0].author.url, undefined);
		assert.strictEqual(body.embeds[0].author.icon_url, undefined);
		assert.strictEqual(body.embeds[0].image, undefined);
		assert.strictEqual(body.embeds[0].onclick, undefined);
		assert.strictEqual(cleanEmbed(null), null);
	});

	await t('a ticket without a creator or channel is refused, not stored half-made', () => {
		assert.throws(() => buildTicketCreate({
			channelId: 'abc',
			createdById: USER,
			messages: [],
			users: [],
		}, {
			categoryId: null,
			encrypt,
			guildId: 'G',
			number: 1,
		}), /channel id/);
		assert.throws(() => buildTicketCreate({
			channelId: CHANNEL,
			createdById: null,
			messages: [],
			users: [],
		}, {
			categoryId: null,
			encrypt,
			guildId: 'G',
			number: 1,
		}), /creator/);
	});

	await t('only known sources are importable', () => {
		assert.ok(isForeignSource('ticketsbot') && isForeignSource('discordchatexporter'));
		for (const bad of ['discord-tickets', '__proto__', 'constructor', '', undefined, 3]) assert.ok(!isForeignSource(bad), String(bad));
		assert.strictEqual(SOURCES.ticketsbot.archives, 2);
	});

	// The manager, against a fake database.
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'check-importers-'));
	const zip = (name, files) => new Promise((resolve, reject) => {
		const out = path.join(dir, name);
		const stream = fs.createWriteStream(out);
		const a = archiver('zip');
		stream.on('close', () => resolve(out));
		a.on('error', reject);
		a.pipe(stream);
		for (const [file, content] of Object.entries(files)) a.append(typeof content === 'string' ? content : JSON.stringify(content), { name: file });
		a.finalize();
	});

	const fakeDb = ({
		present = [], numbers = [], categories = [],
	} = {}) => {
		const calls = {
			categories: [],
			messages: [],
			tickets: [],
		};
		const client = {
			keyv: { delete: () => { } },
			log: {
				info: () => { },
				success: () => { },
				warn: () => { },
			},
			prisma: {
				$transaction: async queries => Promise.all(queries),
				archivedMessage: {
					createMany: async args => {
						calls.messages.push(...args.data);
					},
				},
				category: {
					create: async ({ data }) => {
						calls.categories.push(data);
						return { id: 100 + calls.categories.length };
					},
					findMany: async () => categories,
				},
				guild: { upsert: async () => ({ id: 'G' }) },
				ticket: {
					create: async ({ data }) => {
						calls.tickets.push(data);
						return { id: data.id };
					},
					findMany: async options => (options.where.guildId ? numbers.map(number => ({ number })) : present.map(id => ({ id }))),
				},
			},
		};
		return {
			calls,
			client,
		};
	};
	pools.import = {
		queue: fn => fn({
			importForeignTicket: (json, ...rest) => buildTicketCreate(JSON.parse(json), {
				categoryId: rest[1],
				encrypt,
				guildId: rest[0],
				number: rest[2],
			}),
		}),
	};

	const run = (client, source, paths) => TicketManager.prototype.importForeignArchive.call({
		$numbers: { G: 9 },
		client,
	}, 'G', source, paths, () => { });

	await t('the import adds categories and tickets from both archives of one export', async () => {
		const data = await zip('data.zip', {
			'data.json': ticketsRaw,
			'data.json.sig': 'x',
		});
		const transcripts = await zip('transcripts.zip', {
			'guild_id.txt': '111222333444555666',
			'transcripts/1.json': v2,
			'transcripts/2.json': v1,
		});
		const {
			calls, client,
		} = fakeDb();
		const self = {
			$numbers: { G: 9 },
			client,
		};
		const summary = await TicketManager.prototype.importForeignArchive.call(self, 'G', 'ticketsbot', [transcripts, data], () => { });
		assert.strictEqual(summary.imported, 2);
		assert.strictEqual(summary.skipped, 0);
		assert.strictEqual(summary.categories, 1);
		assert.strictEqual(calls.categories[0].name, 'Support');
		assert.deepStrictEqual(calls.tickets.map(x => x.number), [1, 2], 'source numbers kept when nothing clashes');
		assert.strictEqual(calls.tickets[0].category.connect.id, 101);
		assert.strictEqual(calls.tickets[1].category, undefined);
		assert.strictEqual(calls.messages.length, 3);
		assert.strictEqual(self.$numbers.G, undefined, 'the next-number cache is dropped');
	});

	await t('a rerun skips tickets already here, and an existing category of the same name is reused', async () => {
		const data = await zip('data2.zip', { 'data.json': ticketsRaw });
		const {
			calls, client,
		} = fakeDb({
			categories: [{
				id: 5,
				name: 'SUPPORT',
			}],
			present: [CHANNEL],
		});
		const summary = await run(client, 'ticketsbot', [data]);
		assert.strictEqual(summary.imported, 1);
		assert.strictEqual(summary.skipped, 1);
		assert.strictEqual(summary.categories, 0);
		assert.strictEqual(calls.categories.length, 0);
	});

	await t('numbers that clash are moved after the guild\'s highest', async () => {
		const data = await zip('data3.zip', { 'data.json': ticketsRaw });
		const {
			calls, client,
		} = fakeDb({ numbers: [1, 2, 30] });
		const summary = await run(client, 'ticketsbot', [data]);
		assert.deepStrictEqual(calls.tickets.map(x => x.number), [31, 32]);
		assert.ok(summary.warnings.some(w => /numbered from 31/.test(w)));
	});

	await t('DiscordChatExporter files in a ZIP import through the same path', async () => {
		const file = await zip('dce.zip', { 'one.json': dceChannel('111', [dceMessage(9, USER, '2024-04-01T10:00:00.000+00:00')]) });
		const {
			calls, client,
		} = fakeDb();
		const summary = await run(client, 'discordchatexporter', [file]);
		assert.strictEqual(summary.imported, 1);
		assert.strictEqual(calls.tickets[0].id, '111');
		assert.strictEqual(calls.categories.length, 0);
	});

	await t('an unknown source is refused before a file is opened', async () => {
		await assert.rejects(run(fakeDb().client, 'nope', ['/nonexistent.zip']), /Unknown import source/);
		await assert.rejects(run(fakeDb().client, '__proto__', ['/nonexistent.zip']), /Unknown import source/);
	});

	fs.rmSync(dir, {
		force: true,
		recursive: true,
	});
	console.log(`\n${pass} passed${process.exitCode ? ', some FAILED' : ''}\n`);
	setTimeout(() => process.exit(), 50);
})();

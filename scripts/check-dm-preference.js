/**
 * Checks a member's own switch for the bot's DMs.
 *
 * The rule is one line and easy to get half right: a DM goes out only when the
 * server allows it AND the member has not opted out, and a member can never
 * opt in to a server that turned DMs off. The paths that DM a member without
 * being asked are the automation nodes and the closure message; a DM the
 * member requested (the transcript button) is a reply and is deliberately not
 * covered.
 *
 * No database, no Discord: prisma and the context are stubbed.
 */
const assert = require('assert');
const path = require('path');

const root = path.join(__dirname, '..');
const {
	isDmOptedOut, setDmOptOut,
} = require(path.join(root, 'src', 'lib', 'dm-preference'));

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

/** A prisma stand-in holding `users` rows by id. */
const fakePrisma = (rows = {}) => ({
	rows,
	user: {
		findUnique: async ({ where }) => rows[where.id] ?? null,
		upsert: async ({
			create, update, where,
		}) => {
			rows[where.id] = rows[where.id] ? {
				...rows[where.id],
				...update,
			} : { ...create };
			return rows[where.id];
		},
	},
});

(async () => {
	await t('a member with no row, or no choice, receives DMs', async () => {
		assert.strictEqual(await isDmOptedOut(fakePrisma(), '1'), false, 'a missing row is not an opt-out');
		assert.strictEqual(await isDmOptedOut(fakePrisma({ 1: { dmOptOut: false } }), '1'), false);
		assert.strictEqual(await isDmOptedOut(fakePrisma(), undefined), false, 'no id, no lookup');
	});

	await t('opting out creates the row, and opting back in clears it', async () => {
		const prisma = fakePrisma();
		await setDmOptOut(prisma, '1', true);
		assert.strictEqual(await isDmOptedOut(prisma, '1'), true);
		assert.strictEqual(prisma.rows[1].id, '1', 'the row is created with the member id');
		await setDmOptOut(prisma, '1', false);
		assert.strictEqual(await isDmOptedOut(prisma, '1'), false);
	});

	await t('the choice is the member\'s alone', async () => {
		const prisma = fakePrisma();
		await setDmOptOut(prisma, '1', true);
		assert.strictEqual(await isDmOptedOut(prisma, '2'), false);
	});

	const { makeRunners } = require(path.join(root, 'src', 'lib', 'automations', 'actions'));
	const runners = makeRunners({ user: { id: 'bot' } }, async () => {});

	await t('the DM node skips for a member who opted out, and for a server that turned DMs off', async () => {
		const sent = [];
		const member = {
			id: 'u1',
			send: async payload => sent.push(payload),
		};
		const ctxFor = ({
			disableDMs = false, optedOut = false,
		}) => ({
			client: {},
			getSettings: async () => ({ disableDMs }),
			isDmOptedOut: async id => {
				assert.strictEqual(id, 'u1', 'the opt-out is looked up for the person being messaged');
				return optedOut;
			},
			resolveSubject: async () => member,
			vars: {},
		});
		const node = {
			params: {
				content: 'Hi',
				subject: 'ticketCreator',
			},
		};

		const optedOut = await runners['action.message.dm'](node, ctxFor({ optedOut: true }));
		assert.strictEqual(optedOut.reason, 'dm_opted_out');
		assert.strictEqual(sent.length, 0);

		const serverOff = await runners['action.message.dm'](node, ctxFor({
			disableDMs: true,
			optedOut: false,
		}));
		assert.strictEqual(serverOff.reason, 'dms_disabled');
		assert.strictEqual(sent.length, 0);

		// The server's switch is checked first, so an opted-in member cannot
		// override it either way round.
		const both = await runners['action.message.dm'](node, ctxFor({
			disableDMs: true,
			optedOut: true,
		}));
		assert.strictEqual(both.reason, 'dms_disabled');
	});

	await t('the transcript node skips a DM for a member who opted out, but still posts to a channel', async () => {
		const transcripts = require(path.join(root, 'src', 'lib', 'tickets', 'transcript-html'));
		const original = transcripts.readHtmlTranscript;
		let renders = 0;
		transcripts.readHtmlTranscript = async () => {
			renders++;
			return '<html>hi</html>';
		};

		const sent = [];
		const target = {
			id: 'u1',
			send: async payload => sent.push(payload),
		};
		const ctx = {
			client: {},
			getSettings: async () => ({ disableDMs: false }),
			getTicket: async () => ({
				createdById: 'u1',
				id: 't1',
				number: 3,
			}),
			getTicketChannel: async () => target,
			guildId: '451',
			isDmOptedOut: async () => true,
			resolveSubject: async () => target,
			vars: {},
		};

		try {
			for (const destination of ['opener', 'actor']) {
				const result = await runners['action.ticket.sendTranscript']({ params: { destination } }, ctx);
				assert.strictEqual(result.reason, 'dm_opted_out', destination);
			}
			assert.strictEqual(sent.length, 0);
			assert.strictEqual(renders, 0, 'no transcript is read for a DM nobody will get');

			const inTicket = await runners['action.ticket.sendTranscript']({ params: { destination: 'ticket' } }, ctx);
			assert.strictEqual(inTicket.status, undefined, 'a post in the ticket is not a DM');
			assert.strictEqual(sent.length, 1);
		} finally {
			transcripts.readHtmlTranscript = original;
		}
	});

	await t('/dms stores the choice, answers privately, and works in a DM', async () => {
		const Command = require(path.join(root, 'src', 'commands', 'slash', 'dms'));
		const prisma = fakePrisma();
		const messages = {
			'commands.slash.dms.response.off.description': 'off-desc',
			'commands.slash.dms.response.off.title': 'off-title',
			'commands.slash.dms.response.on.description': 'on-desc',
			'commands.slash.dms.response.on.title': 'on-title',
		};
		const client = {
			i18n: {
				getAllMessages: () => ({}),
				getLocale: () => key => messages[key],
				getMessage: () => undefined,
				locales: ['en-GB'],
			},
			// What the command framework asks of a client at construction.
			mods: new Map([['commands', {}]]),
			prisma: {
				...prisma,
				guild: { findUnique: async () => null },
			},
		};
		const command = new Command(client, {});

		const replies = [];
		const interactionFor = receive => ({
			deferReply: async options => replies.push({ deferred: options }),
			editReply: async payload => replies.push({ reply: payload }),
			guildId: null,
			locale: 'en-GB',
			options: { getBoolean: () => receive },
			user: { id: 'u9' },
		});

		await command.run(interactionFor(false));
		assert.strictEqual(await isDmOptedOut(prisma, 'u9'), true, 'receive:false opts out');
		assert.ok(replies[0].deferred.flags, 'the answer is ephemeral');
		assert.strictEqual(replies[1].reply.embeds[0].data.title, 'off-title');

		await command.run(interactionFor(true));
		assert.strictEqual(await isDmOptedOut(prisma, 'u9'), false, 'receive:true opts back in');
		assert.strictEqual(replies[3].reply.embeds[0].data.title, 'on-title');
	});

	console.log(`\n${pass} checks passed${process.exitCode ? ' (with failures above)' : ''}\n`);
})();

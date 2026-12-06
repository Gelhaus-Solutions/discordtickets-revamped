/**
 * Checks the embed footer: its placeholders, its icon choice, the uploaded
 * image's validation, and that no call site still builds a footer by hand.
 *
 * No database and no Discord connection.
 */

const assert = require('assert');
const path = require('path');
const {
	readdirSync, readFileSync,
} = require('fs');

const root = path.join(__dirname, '..');
const placeholders = require(path.join(root, 'src', 'lib', 'placeholders'));
const {
	FOOTER_ICONS,
	FOOTER_TEXT_MAX,
	footerFor,
	footerIconURL,
	footerText,
} = require(path.join(root, 'src', 'lib', 'footer'));
const {
	FOOTER_ICON_MAX_BYTES,
	validateFooterIcon,
} = require(path.join(root, 'src', 'lib', 'footer-icon'));
const { GUILD_SETTINGS_FIELDS } = require(path.join(root, 'src', 'lib', 'schemas', 'importable'));

const pending = [];
const t = (name, fn) => {
	pending.push((async () => {
		try {
			await fn();
			console.log('  ok  ', name);
		} catch (e) {
			console.log('  FAIL', name, '\n       ', e.message);
			process.exitCode = 1;
		}
	})());
};

const guild = {
	iconURL: () => 'https://cdn.discordapp.com/icons/1/abc.png',
	id: '451745464480432129',
	memberCount: 1234,
	name: 'Test Server',
};

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const uri = (type, bytes) => `data:${type};base64,${bytes.toString('base64')}`;

process.env.HTTP_EXTERNAL = 'https://tickets.example.com';

t('the footer context offers the server details and nothing that needs a ticket', () => {
	const tokens = placeholders.tokensFor('footer').sort();
	assert.deepStrictEqual(tokens, ['members', 'server']);
});

t('time placeholders are not offered in a footer, whose text cannot render a timestamp', () => {
	for (const token of ['time', 'date', 'datetime', 'relative']) {
		const entry = placeholders.PLACEHOLDERS.find(p => p.token === token || (p.aliases ?? []).includes(token));
		if (entry) assert.ok(!('footer' in entry.contexts), `{${token}} must not be offered in a footer`);
	}
});

t('footer text fills in the server name and member count', () => {
	assert.strictEqual(footerText('{server} has {members} members', guild), 'Test Server has 1234 members');
	assert.strictEqual(footerText('{{ server }}', guild), 'Test Server');
});

t('footer text leaves other contexts\' placeholders alone', () => {
	assert.strictEqual(footerText('{name} {num}', guild), '{name} {num}');
});

t('plain footer text, including the default, is untouched', () => {
	const plain = 'Discord Tickets by eartharoid™ & egelhaus™';
	assert.strictEqual(footerText(plain, guild), plain);
	assert.strictEqual(footerText(null, guild), null);
	assert.strictEqual(footerText('', guild), '');
});

t('footer text is cut to what Discord accepts', () => {
	assert.strictEqual(footerText('x'.repeat(FOOTER_TEXT_MAX + 50), guild).length, FOOTER_TEXT_MAX);
});

t('a missing guild yields empty placeholders rather than a throw', () => {
	assert.strictEqual(footerText('a {server} b', null), 'a  b');
});

t('the default icon is the server icon, as before the choice existed', () => {
	assert.strictEqual(footerIconURL(guild, {}), guild.iconURL());
	assert.strictEqual(footerIconURL(guild, { footerIcon: 'guild' }), guild.iconURL());
	assert.strictEqual(footerIconURL(guild, null), guild.iconURL());
});

t('none gives no icon', () => {
	assert.strictEqual(footerIconURL(guild, { footerIcon: 'none' }), null);
});

t('custom points at the served image and changes with the version', () => {
	const a = footerIconURL(guild, {
		footerIcon: 'custom',
		footerIconVersion: 1,
	});
	const b = footerIconURL(guild, {
		footerIcon: 'custom',
		footerIconVersion: 2,
	});
	assert.strictEqual(a, `https://tickets.example.com/api/footer-icon/${guild.id}?v=1`);
	assert.notStrictEqual(a, b);
});

t('custom without an image falls back to the server icon', () => {
	assert.strictEqual(footerIconURL(guild, {
		footerIcon: 'custom',
		footerIconVersion: 0,
	}), guild.iconURL());
});

t('custom without a public address falls back to the server icon', () => {
	const saved = process.env.HTTP_EXTERNAL;
	delete process.env.HTTP_EXTERNAL;
	assert.strictEqual(footerIconURL(guild, {
		footerIcon: 'custom',
		footerIconVersion: 3,
	}), guild.iconURL());
	process.env.HTTP_EXTERNAL = saved;
});

t('footerFor returns the pair an embed takes', () => {
	assert.deepStrictEqual(
		footerFor(guild, {
			footer: 'Hi {server}',
			footerIcon: 'none',
		}),
		{
			iconURL: null,
			text: 'Hi Test Server',
		},
	);
	assert.deepStrictEqual(footerFor(null, null), {
		iconURL: null,
		text: null,
	});
});

t('every icon mode the API accepts is one the footer understands', () => {
	assert.deepStrictEqual([...FOOTER_ICONS].sort(), ['custom', 'guild', 'none']);
	assert.ok(GUILD_SETTINGS_FIELDS.includes('footerIcon'));
	assert.ok(!GUILD_SETTINGS_FIELDS.includes('footerIconVersion'));
});

t('a PNG data URI is accepted and decoded', () => {
	const out = validateFooterIcon(uri('image/png', PNG));
	assert.strictEqual(out.contentType, 'image/png');
	assert.ok(out.data.equals(PNG));
});

t('each accepted type needs its own signature', () => {
	assert.ok(validateFooterIcon(uri('image/gif', Buffer.from('GIF89a....'))));
	assert.ok(validateFooterIcon(uri('image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0]))));
	assert.ok(validateFooterIcon(uri('image/webp', Buffer.from('RIFF....WEBPVP8 '))));
	assert.throws(() => validateFooterIcon(uri('image/png', Buffer.from('GIF89a....'))), /not the image type/);
});

t('SVG, URLs and non-strings are rejected', () => {
	assert.throws(() => validateFooterIcon(uri('image/svg+xml', Buffer.from('<svg/>'))), /PNG, JPEG, GIF or WebP/);
	assert.throws(() => validateFooterIcon('https://example.com/a.png'), /PNG, JPEG, GIF or WebP/);
	assert.throws(() => validateFooterIcon(null), /PNG, JPEG, GIF or WebP/);
	assert.throws(() => validateFooterIcon(undefined), /PNG, JPEG, GIF or WebP/);
});

t('an image over the limit is rejected', () => {
	const big = Buffer.concat([PNG, Buffer.alloc(FOOTER_ICON_MAX_BYTES)]);
	assert.throws(() => validateFooterIcon(uri('image/png', big)), /smaller than/);
});

t('no call site builds a footer from the raw column', () => {
	const offenders = [];
	const walk = dir => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (['node_modules', 'build', 'dashboard', 'locales'].includes(entry.name)) continue;
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
			} else if (entry.name.endsWith('.js') && !full.endsWith(path.join('lib', 'footer.js'))) {
				const source = readFileSync(full, 'utf8');
				if (/text:\s*[\w.]+\.footer\s*[,}\n]/.test(source)) offenders.push(path.relative(root, full));
			}
		}
	};
	walk(path.join(root, 'src'));
	assert.deepStrictEqual(offenders, []);
});

t('the public route serves only an image and answers 404 for anything else', async () => {
	const route = require(path.join(root, 'src', 'routes', 'api', 'footer-icon', '[guild].js')).get();
	const sent = [];
	const res = {
		code(c) {
			sent.push(c);
			return this;
		},
		header() {
			return this;
		},
		send(v) {
			sent.push(v);
			return this;
		},
	};
	const client = { prisma: { guildFooterIcon: { findUnique: async () => null } } };
	await route.handler({
		params: { guild: 'not-a-snowflake' },
		routeOptions: { config: { client } },
	}, res);
	await route.handler({
		params: { guild: guild.id },
		routeOptions: { config: { client } },
	}, res);
	assert.deepStrictEqual(sent.filter(v => typeof v === 'number'), [404, 404]);
});

Promise.all(pending);

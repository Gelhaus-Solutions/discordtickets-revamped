/**
 * The footer every embed the bot sends carries: its text and its icon.
 *
 * Before this module each of the seventy-odd `new ExtendedEmbedBuilder({ iconURL,
 * text })` call sites read `guild.footer` raw and passed the server's own icon
 * unconditionally, so neither a `{server}` placeholder nor leaving the icon off
 * was possible without editing every one of them. They now all ask here, so the
 * rules live in one place.
 *
 * Takes the Discord guild and the stored settings row separately because the two
 * halves live in different places: the server name, member count and icon come
 * from Discord, the template and the icon choice from the database.
 */

const { substituteIn } = require('./placeholders');

/** `guild` is the server's own icon, which is what every footer showed before the choice existed. */
const FOOTER_ICONS = ['custom', 'guild', 'none'];

/** Discord rejects an embed footer longer than this. */
const FOOTER_TEXT_MAX = 2048;

/** The path the uploaded image is served from, beside the other unauthenticated routes. */
const footerIconPath = guildId => `/api/footer-icon/${guildId}`;

/**
 * The footer text with its placeholders filled in.
 * @param {?string} template the stored footer
 * @param {?import('discord.js').Guild} guild
 * @returns {?string}
 */
function footerText(template, guild) {
	if (typeof template !== 'string' || !template) return template ?? null;
	const text = substituteIn('footer', template, {
		members: guild?.memberCount ?? '',
		server: guild?.name ?? '',
	});
	return text.slice(0, FOOTER_TEXT_MAX);
}

/**
 * The icon URL for a footer, or `null` for no icon.
 *
 * `custom` without an uploaded image, or without a public address to serve it
 * from, falls back to the server's icon rather than to nothing: a footer that
 * silently loses its icon is harder to notice than one that shows the old one.
 *
 * @param {?import('discord.js').Guild} guild
 * @param {?{footerIcon?: string, footerIconVersion?: number}} settings
 * @returns {?string}
 */
function footerIconURL(guild, settings) {
	const mode = settings?.footerIcon ?? 'guild';
	if (mode === 'none') return null;
	if (mode === 'custom' && guild?.id && settings.footerIconVersion > 0 && process.env.HTTP_EXTERNAL) {
		return `${process.env.HTTP_EXTERNAL}${footerIconPath(guild.id)}?v=${settings.footerIconVersion}`;
	}
	return guild?.iconURL?.() ?? null;
}

/**
 * The `{ iconURL, text }` pair `ExtendedEmbedBuilder` and `setFooter` take.
 *
 * @param {?import('discord.js').Guild} guild
 * @param {?{footer?: ?string, footerIcon?: string, footerIconVersion?: number}} settings
 * @returns {{iconURL: ?string, text: ?string}}
 */
function footerFor(guild, settings) {
	return {
		iconURL: footerIconURL(guild, settings),
		text: footerText(settings?.footer, guild),
	};
}

module.exports = {
	FOOTER_ICONS,
	FOOTER_TEXT_MAX,
	footerFor,
	footerIconPath,
	footerIconURL,
	footerText,
};

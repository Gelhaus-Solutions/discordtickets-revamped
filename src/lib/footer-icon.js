/**
 * Validation for an uploaded embed footer image.
 *
 * Kept apart from `footer.js` so that module stays free of anything but string
 * work. The image arrives as a data URI, like the bot avatar, and is stored as
 * bytes: Discord's media proxy needs a URL it can fetch, so the bot serves it.
 */

/** A footer icon is drawn about 20px wide; this leaves room for a sharp one. */
const FOOTER_ICON_MAX_BYTES = 512 * 1024;

const DATA_URI = /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/;

/** Does the file start the way its declared type says? */
const SIGNATURES = {
	'image/gif': buffer => buffer.subarray(0, 4).toString('latin1') === 'GIF8',
	'image/jpeg': buffer => buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff,
	'image/png': buffer => buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
	'image/webp': buffer => buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP',
};

/**
 * @param {unknown} value a `data:image/...;base64,...` string
 * @returns {{contentType: string, data: Buffer}}
 * @throws {Error} with a message the dashboard shows verbatim
 */
function validateFooterIcon(value) {
	const match = typeof value === 'string' ? DATA_URI.exec(value) : null;
	if (!match) throw new Error('The footer icon must be a PNG, JPEG, GIF or WebP image.');

	const [, contentType, base64] = match;
	const data = Buffer.from(base64, 'base64');
	if (data.length > FOOTER_ICON_MAX_BYTES) {
		throw new Error(`The footer icon must be smaller than ${FOOTER_ICON_MAX_BYTES / 1024} KB.`);
	}
	if (!SIGNATURES[contentType](data)) throw new Error('The file is not the image type it claims to be.');

	return {
		contentType,
		data,
	};
}

module.exports = {
	FOOTER_ICON_MAX_BYTES,
	validateFooterIcon,
};

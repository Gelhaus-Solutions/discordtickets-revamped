/**
 * `JSON.parse` for files written by Go, which emits snowflakes as bare numbers.
 *
 * A 64-bit id past 2^53 does not survive `JSON.parse`: the last digits are
 * rounded, and the id then names a different user or channel. The reviver's
 * `context.source` carries the literal as written, so an integer that is not
 * safe is kept as that string. Safe numbers stay numbers.
 *
 * @param {string} text
 * @returns {unknown}
 */
function parseLossless(text) {
	return JSON.parse(text, (key, value, context) => {
		if (
			typeof value === 'number' &&
			Number.isInteger(value) &&
			!Number.isSafeInteger(value) &&
			typeof context?.source === 'string' &&
			/^-?\d+$/.test(context.source)
		) {
			return context.source;
		}
		return value;
	});
}

module.exports = { parseLossless };

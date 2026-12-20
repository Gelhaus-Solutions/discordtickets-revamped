import ms from 'ms';

/**
 * Parse a duration the admin typed, or throw an error naming the field.
 *
 * `ms` answers `undefined` for text it cannot read, which the forms used to
 * turn into `0` ("no cooldown") or drop from the request ("keep the old value").
 *
 * @param {string} label
 * @param {string} text
 * @returns {number} milliseconds
 */
export function duration(label, text) {
	const value = ms(String(text).trim());
	if (typeof value !== 'number' || Number.isNaN(value)) {
		throw new Error(`${label} is not a valid duration, for example 10m or 1h.`);
	}
	return value;
}

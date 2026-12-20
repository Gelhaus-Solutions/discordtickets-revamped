import { error } from '@sveltejs/kit';

/**
 * GET a JSON endpoint from a page loader, ending the load with the API's own
 * status and message when it fails.
 *
 * Without this a failed lookup (the bot cannot reach the guild) arrives as an
 * error object where the page expects a list, and the page then dies on
 * `channels.filter is not a function` instead of saying what went wrong.
 *
 * @param {typeof fetch} fetch the loader's fetch
 * @param {string} url
 */
export async function fetchJSON(fetch, url) {
	const response = await fetch(url, { credentials: 'include' });
	const isJSON = response.headers.get('Content-Type')?.includes('json');
	const body = isJSON ? await response.json() : await response.text();
	if (!response.ok) error(response.status, isJSON ? JSON.stringify(body) : body);
	return body;
}

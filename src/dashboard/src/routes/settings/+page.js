import { fetchJSON } from '$lib/util/load.js';

/** @type {import('./$types').PageLoad} */
export async function load({ fetch }) {
	return {
		guilds: await fetchJSON(fetch, '/api/admin/guilds')
	};
}

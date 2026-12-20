import { error } from '@sveltejs/kit';
import { fetchJSON } from '$lib/util/load.js';
/** @type {import('./$types').PageLoad} */
export async function load({ fetch, params }) {
	const fetchOptions = { credentials: 'include' };
	const response = await fetch(`/api/admin/guilds/${params.guild}/settings`, fetchOptions);
	const isJSON = response.headers.get('Content-Type')?.includes('json');
	const body = isJSON ? await response.json() : await response.text();
	if (!response.ok) {
		error(response.status, isJSON ? JSON.stringify(body) : body);
	} else {
		return {
			settings: body,
			channels: await fetchJSON(
				fetch,
				`/api/admin/guilds/${params.guild}/data?query=channels.cache`
			),
			locales: await fetchJSON(fetch, '/api/locales'),
			roles: await fetchJSON(
				fetch,
				`/api/admin/guilds/${params.guild}/data?query=roles.cache`
			)
		};
	}
}

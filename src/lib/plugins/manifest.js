/**
 * `plugin.json`: what a plugin says about itself, and the check that it says it
 * properly.
 *
 * Pure: takes the parsed object and the folder name, returns errors. Nothing
 * here reads a file or runs plugin code, so a manifest can be refused before a
 * line of the plugin has been loaded.
 */

const path = require('path');
const semver = require('semver');
const {
	PERMISSIONS,
	PLUGIN_API_VERSION,
	PLUGIN_ID,
} = require('./constants');

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * @typedef {object} Manifest
 * @property {string} id           the folder name and the config key
 * @property {string} name
 * @property {string} version      semver
 * @property {number} apiVersion   must equal PLUGIN_API_VERSION
 * @property {string} main         entry file, relative to the folder
 * @property {string} [description]
 * @property {string[]} permissions what it asks for; the operator grants them
 * @property {string[]} hosts      hostnames `api.http` may reach
 */

/**
 * @param {unknown} raw the parsed plugin.json
 * @param {string} folder the plugin's folder name
 * @returns {{manifest: ?Manifest, errors: string[]}}
 */
function validateManifest(raw, folder) {
	const errors = [];
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
		return {
			errors: ['plugin.json is not an object'],
			manifest: null,
		};
	}

	if (typeof raw.id !== 'string' || !PLUGIN_ID.test(raw.id)) {
		errors.push('id must be 2-32 characters: lowercase letters, digits and hyphens, starting with a letter');
	} else if (raw.id !== folder) {
		errors.push(`id "${raw.id}" must match the folder name "${folder}"`);
	}

	if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 80) errors.push('name is required (up to 80 characters)');
	if (typeof raw.version !== 'string' || !semver.valid(raw.version)) errors.push('version must be a semantic version such as 1.0.0');
	if (raw.apiVersion !== PLUGIN_API_VERSION) {
		errors.push(`apiVersion must be ${PLUGIN_API_VERSION} (this bot offers plugin API ${PLUGIN_API_VERSION})`);
	}
	if (raw.description !== undefined && (typeof raw.description !== 'string' || raw.description.length > 300)) {
		errors.push('description must be text of up to 300 characters');
	}

	const main = raw.main ?? 'index.js';
	if (typeof main !== 'string' || !main || path.isAbsolute(main) || main.split(/[\\/]/).includes('..') || !/\.c?js$/.test(main)) {
		errors.push('main must be a .js or .cjs file inside the plugin folder');
	}

	const permissions = raw.permissions ?? [];
	if (!Array.isArray(permissions) || permissions.some(p => typeof p !== 'string')) {
		errors.push('permissions must be a list of names');
	} else {
		const unknown = permissions.filter(p => !(p in PERMISSIONS));
		if (unknown.length) errors.push(`unknown permissions: ${unknown.join(', ')}`);
		if (permissions.includes('messages:content') && !permissions.includes('events:messages')) {
			errors.push('messages:content needs events:messages');
		}
	}

	const hosts = raw.hosts ?? [];
	if (!Array.isArray(hosts) || hosts.some(h => typeof h !== 'string' || !HOST.test(h))) {
		errors.push('hosts must be a list of hostnames such as api.example.com');
	} else if (Array.isArray(permissions) && permissions.includes('http') && hosts.length === 0) {
		errors.push('http needs at least one host');
	} else if (hosts.length && Array.isArray(permissions) && !permissions.includes('http')) {
		errors.push('hosts is only used with the http permission');
	}

	if (errors.length) {
		return {
			errors,
			manifest: null,
		};
	}
	return {
		errors,
		manifest: {
			apiVersion: raw.apiVersion,
			description: raw.description ?? '',
			hosts: [...hosts],
			id: raw.id,
			main,
			name: raw.name.trim(),
			permissions: [...new Set(permissions)],
			version: raw.version,
		},
	};
}

/**
 * Permissions the manifest asks for that the operator's config does not grant.
 *
 * @param {Manifest} manifest
 * @param {unknown} granted `plugins.<id>.permissions` from config.yml
 * @returns {string[]} empty when everything asked for is granted
 */
function missingGrants(manifest, granted) {
	const list = Array.isArray(granted) ? granted : [];
	return manifest.permissions.filter(p => !list.includes(p));
}

module.exports = {
	missingGrants,
	validateManifest,
};

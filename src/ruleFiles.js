/**
 * Where the rule FILE lives and where the rule TEXT is remembered.
 *
 * Two separate stores on purpose:
 *   rules.yml        — what the human edits (global, plus one per workspace)
 *   rule-texts.json  — what a decision was based on, keyed by a hash of the rule's content
 *
 * Keeping the second apart from entries.json means the ledger's shape never changes: a row
 * only ever carries `ruleRef`, a short string. Exporters, the panel and every existing test see
 * exactly the same document they saw before.
 */
import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { canonicalRule, ruleHashOf } from './rules.js';

/** The rule file a session should use, or '' when the feature is off. */
export function ruleFileFor(root, workspaceKey, enabled) {
	if (enabled !== true) return '';
	if (typeof root !== 'string' || root === '') return '';
	return workspaceKey === '' ? join(root, 'rules.yml') : join(root, 'rules.' + workspaceKey + '.yml');
}

/** A stable, filesystem-safe key for one workspace path. */
export function workspaceKeyOf(path) {
	const text = typeof path === 'string' ? path : '';
	if (text === '') return '';
	// Lower-cased and slash-normalised first: Windows hands back the same directory spelled
	// three ways (D:\x, D:/x, d:\x) and each spelling must land on the same rule file.
	const normal = text.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
	let hash = 5381;
	for (let i = 0; i < normal.length; i += 1) hash = ((hash << 5) + hash + normal.charCodeAt(i)) >>> 0;
	return hash.toString(16).padStart(8, '0');
}

/** Read one rule file. Returns the text, or '' when there is no such file. */
export async function readRuleFile(path) {
	if (typeof path !== 'string' || path === '') return '';
	try {
		return await readFile(path, 'utf8');
	} catch {
		return '';
	}
}

/**
 * The remembered rule texts: `{ [ref]: { text, lastUsed } }`.
 *
 * Read lazily and written coalesced — a rule that fires fifty times an hour must not cost
 * fifty file writes, and it must not cost fifty *entries* either: the ref is content-addressed
 * so the same rule version is stored once no matter how often it fires.
 */
export function createRuleTexts(path) {
	let map = null;
	let writing = Promise.resolve();
	let dirty = false;

	const load = async () => {
		if (map !== null) return map;
		try {
			const raw = await readFile(path, 'utf8');
			const parsed = JSON.parse(raw);
			map = parsed !== null && typeof parsed === 'object' && parsed.entries !== null && typeof parsed.entries === 'object' ? parsed.entries : {};
		} catch {
			map = {};
		}
		return map;
	};

	const flush = async () => {
		if (dirty !== true) return;
		dirty = false;
		const snapshot = { version: 1, entries: map ?? {} };
		const temp = path + '.tmp';
		try {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(temp, JSON.stringify(snapshot), 'utf8');
			await rename(temp, path);
		} catch {
			/* a lost rule text costs a lookup, never a decision */
		}
	};

	return {
		/** Remember what this ref means. Idempotent: the same ref writes nothing. */
		async remember(ref, text) {
			const entries = await load();
			const stamp = Date.now();
			const existing = entries[ref];
			if (existing !== undefined && existing.text === text) {
				existing.lastUsed = stamp;
				dirty = true;
				writing = writing.then(flush, flush);
				return ref;
			}
			entries[ref] = { text, lastUsed: stamp };
			dirty = true;
			writing = writing.then(flush, flush);
			return ref;
		},
		async get(ref) {
			const entries = await load();
			return entries[ref] === undefined ? undefined : entries[ref].text;
		},
		async size() {
			const entries = await load();
			return Object.keys(entries).length;
		},
		/** Entries referenced by an export: recipients get the texts, not the whole history. */
		async pickup(refs) {
			const entries = await load();
			const out = {};
			for (const ref of new Set(Array.isArray(refs) ? refs : [])) {
				if (entries[ref] !== undefined) out[ref] = entries[ref].text;
			}
			return out;
		},
		flush,
	};
}

/** The ref for one rule: builtins hash behaviour only, user rules hash behaviour + reason. */
export function refForRule(rule, builtinName) {
	if (typeof builtinName === 'string' && builtinName !== '') {
		return 'builtin:' + builtinName + ':' + ruleHashOf(rule, { withReason: false });
	}
	return ruleHashOf(rule, { withReason: true });
}

/** What gets remembered: builtins store their behaviour, user rules store the reason too. */
export function textForRule(rule, builtinName) {
	const withReason = typeof builtinName === 'string' && builtinName !== '' ? false : true;
	return canonicalRule(rule, withReason);
}

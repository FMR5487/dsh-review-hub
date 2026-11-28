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
import { mkdir, readFile, writeFile, rename, unlink } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { canonicalRule, parseRules, ruleHashOf } from './rules.js';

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

/**
 * The text a workspace file starts from: the built-in defaults, not the current global file.
 *
 * Copying the global file would freeze whatever it happened to say that day — a workspace
 * opened today would silently ignore rules added tomorrow, and its owner would have no way to
 * tell that from "rules I never wrote". The defaults are a known starting point; the global
 * file is someone's current opinion.
 */
export function defaultRuleFileText(builtinRules, workspace) {
	const list = Array.isArray(builtinRules) ? builtinRules : [];
	const lines = [
		// The workspace this file governs, spelled out. A fingerprint is not a memory aid — a
		// year from now nobody can say which directory `rules.aecf998a.yml` belonged to.
		...(typeof workspace === 'string' && workspace !== '' ? ['# 工作区：' + workspace] : []),
		'# 明镜规则文件 —— 命中的调用直接放行，不送 AI，但仍记进台账。',
		'# 文件存在即生效；删掉它，这个工作区就回到全局规则。',
		'# 可写字段：match.tools / match.params / action(allow|ask|deny) / reason',
		'version: 1',
		'rules:',
	];
	for (const rule of list) {
		const tools = (rule.match?.tools ?? []).join(', ');
		lines.push('  - match:');
		lines.push('      tools: [' + tools + ']');
		const params = rule.match?.params ?? {};
		const keys = Object.keys(params);
		if (keys.length > 0) {
			lines.push('      params:');
			for (const key of keys) lines.push('        ' + key + ': [' + (params[key] ?? []).join(', ') + ']');
		}
		lines.push('    action: ' + String(rule.action ?? 'allow'));
		lines.push('    reason: ' + String(rule.reason ?? 'builtin.' + rule.id));
	}
	return lines.join('\n') + '\n';
}

/** Do these two rule files say the same thing? Formatting and comments do not count. */
export function sameRuleContent(left, right) {
	const a = parseRules(String(left ?? ''));
	const b = parseRules(String(right ?? ''));
	if (a.error !== undefined || b.error !== undefined) {
		// A file that cannot be parsed is never "the same as" anything: deleting it would destroy
		// something nobody could read back.
		return false;
	}
	return JSON.stringify(a.rules) === JSON.stringify(b.rules);
}

/**
 * Turn the per-workspace switch on: write the default file if there is none.
 * Returns what happened so the panel can say it.
 */
export async function enableWorkspaceRules(path, builtinRules, workspace) {
	const existing = await readRuleFile(path);
	if (existing !== '') return { created: false, path };
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, defaultRuleFileText(builtinRules, workspace), 'utf8');
	return { created: true, path };
}

/**
 * Turn it off: delete the file, but only when nothing in it was edited.
 *
 * A file that was edited stays: "I cleared every rule" and "I never touched this" are two
 * different intentions, and only the second one is safe to undo silently.
 */
export async function disableWorkspaceRules(path, builtinRules, workspace) {
	const existing = await readRuleFile(path);
	if (existing === '') return { removed: false, kept: false, path };
	// The header comment is part of the generated text, and `sameRuleContent` compares parsed
	// rules (comments do not count) — so an untouched file still compares equal and is deleted.
	const pristine = sameRuleContent(existing, defaultRuleFileText(builtinRules, workspace));
	if (pristine === false) return { removed: false, kept: true, path };
	try {
		await unlink(path);
	} catch {
		return { removed: false, kept: true, path };
	}
	return { removed: true, kept: false, path };
}

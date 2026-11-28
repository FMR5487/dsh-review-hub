/**
 * Ledger export: the same rows the panel shows, as CSV or JSON.
 * CSV carries a UTF-8 BOM and CRLF so Excel opens Chinese labels correctly.
 */

import { redactText } from './evidence.js';

export const EXPORT_FIELDS = Object.freeze([
	'ts',
	'sessionId',
	'toolName',
	'outcome',
	'decidedBy',
	'riskLevel',
	'riskRule',
	'decisionMs',
	'argsSummary',
	'reason',
	'ruleRef',
]);

function isoOf(ts) {
	const value = Number(ts);
	if (Number.isFinite(value) === false || value <= 0) return '';
	return new Date(value).toISOString();
}

function cell(value) {
	if (value === undefined || value === null) return '';
	const text = String(value);
	return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
}

/** Keys that carry the command line, most specific first. Same ladder as the panel. */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'code'];
/** How much of a non-command argument blob an export keeps. */
const ARGS_CAP = 2000;

/**
 * The full argument text, shaped for the export.
 *
 * The panel shortens a long command to head+tail because a screen is small. An export has no
 * such limit and exists to be read later, where a command with its middle cut out answers
 * nothing — 13% of a real ledger was affected. So: rebuild the full text here, and redact it.
 *
 * A command keeps its whole body. Everything else (a write's content, a JSON soup) is capped:
 * those are not commands, and one 200 KB blob in a CSV helps nobody.
 */
function fullArgsOf(row) {
	const summary = typeof row?.argsSummary === 'string' ? row.argsSummary : '';
	const raw = typeof row?.argsText === 'string' ? row.argsText : '';
	if (raw.trim().charAt(0) !== '{') return summary;
	let parsed;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return summary;
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return summary;
	for (const key of COMMAND_KEYS) {
		const value = parsed[key];
		if (typeof value === 'string' && value !== '') return value;
	}
	// Not a command: keep the summary the panel already shaped when it is informative, and
	// only reach for the raw blob when the summary was cut.
	if (summary !== '' && summary.includes('omitted') === false) return summary;
	const text = raw;
	return text.length > ARGS_CAP ? text.slice(0, ARGS_CAP) : text;
}

function rowOf(row) {
	return {
		ts: isoOf(row?.ts),
		sessionId: row?.sessionId ?? '',
		toolName: row?.toolName ?? '',
		outcome: row?.outcome ?? '',
		decidedBy: row?.decidedBy ?? '',
		riskLevel: row?.riskLevel ?? '',
		riskRule: row?.riskRule ?? '',
		decisionMs: row?.decisionMs ?? '',
		// The ledger keeps the original text on purpose (the panel shows the real command,
		// and revert/diff depend on it), but an export leaves the machine — it is the one
		// path where a credential in a command must not survive (audit 2026-11-18).
		argsSummary: redactText(fullArgsOf(row)),
		reason: redactText(row?.reason ?? ''),
		ruleRef: row?.ruleRef ?? '',
	};
}

/** RFC4180 + BOM + CRLF. */
export function toCsv(rows) {
	const lines = [EXPORT_FIELDS.join(',')];
	for (const row of rows ?? []) {
		const flat = rowOf(row);
		lines.push(EXPORT_FIELDS.map((field) => cell(flat[field])).join(','));
	}
	return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

export function toJson(rows, extra) {
	const doc = { version: 1, fields: EXPORT_FIELDS, rows: (rows ?? []).map(rowOf) };
	// Only the rule texts this export actually references: an archive that carries every rule
	// version ever seen would be mostly unrelated history.
	const texts = extra?.ruleTexts;
	if (texts !== null && typeof texts === 'object') {
		const used = {};
		for (const row of doc.rows) {
			if (row.ruleRef !== '' && texts[row.ruleRef] !== undefined) used[row.ruleRef] = texts[row.ruleRef];
		}
		if (Object.keys(used).length > 0) doc.ruleTexts = used;
	}
	return JSON.stringify(doc, null, 2);
}

/** A filename-safe slug: letters, digits and CJK survive, everything else becomes '-'. */
export function slugOf(text, max) {
	const cleaned = String(text ?? '').trim().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
	return cleaned.slice(0, Number(max) > 0 ? Number(max) : 40);
}

/**
 * The download name, prefixed with the session title so a folder of exports is
 * readable: `review-hub-<会话标题>-session-<stamp>.csv`.
 */
export function fileName(scope, format, title) {
	const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
	const slug = slugOf(title, 40);
	const prefix = slug === '' ? 'review-hub' : 'review-hub-' + slug;
	return prefix + '-' + scope + '-' + stamp + '.' + (format === 'json' ? 'json' : 'csv');
}

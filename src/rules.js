/**
 * Declarative rules: the parser, the validator, and the hash.
 *
 * Why hand-written instead of the `yaml` package: that package is 686 KB across 233 files
 * (larger than this whole plugin) and it cannot run in the browser, where the settings
 * editor also has to read the same file. One parser shared by both halves beats two that
 * can disagree.
 *
 * The subset is deliberate: it covers what a rule file needs and refuses everything else
 * with a line number, rather than silently reading it as something it is not.
 */

import { createHash } from 'node:crypto';

const ALLOWED_ACTIONS = new Set(['allow', 'ask', 'deny']);

/** Words that mean "a construct this parser does not implement". Refused loudly, never faked. */
const UNSUPPORTED = [
	{ test: /^\s*-?\s*\S+:\s*[|>]\s*$/, why: '多行字符串（| 或 >）' },
	{ test: /^\s*(&|\*)\S/, why: '锚点与引用（& 或 *）' },
	{ test: /\t/, why: '制表符缩进（请用空格）' },
	{ test: /:\s*\{/, why: '流式对象 { }（请用块式缩进）' },
	{ test: /^\s*-\s*\{/, why: '流式对象 { }（请用块式缩进）' },
];

/** Strip a trailing comment, but never inside quotes. */
function stripComment(line) {
	let quote = '';
	for (let i = 0; i < line.length; i += 1) {
		const ch = line[i];
		if (quote !== '') {
			if (ch === quote) quote = '';
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; continue; }
		if (ch === '#') {
			// A '#' starts a comment only at the start or after whitespace.
			if (i === 0 || /\s/.test(line[i - 1]) === true) return line.slice(0, i);
		}
	}
	return line;
}

/** Scalars: quoted strings keep their insides verbatim, everything else is trimmed text. */
function scalarOf(raw) {
	const text = String(raw).trim();
	if (text.length >= 2) {
		const first = text[0];
		const last = text[text.length - 1];
		if ((first === '"' || first === "'") && last === first) return text.slice(1, -1);
	}
	return text;
}

/** `[a, b]` → ['a','b']; a bare word → ['a']. */
function listOf(raw) {
	const text = String(raw).trim();
	if (text.startsWith('[') === false) {
		const one = scalarOf(text);
		return one === '' ? [] : [one];
	}
	if (text.endsWith(']') === false) throw new Error('行内数组缺少右括号');
	const inner = text.slice(1, -1).trim();
	if (inner === '') return [];
	const out = [];
	let current = '';
	let quote = '';
	for (const ch of inner) {
		if (quote !== '') {
			if (ch === quote) quote = '';
			current += ch;
			continue;
		}
		if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
		if (ch === ',') { out.push(scalarOf(current)); current = ''; continue; }
		current += ch;
	}
	out.push(scalarOf(current));
	return out.filter((item) => item !== '');
}

/**
 * A rule as written. Returns `{rules, error}` — never throws, so a caller on the approval
 * hot path cannot be taken down by a typo in a config file.
 */
export function parseRules(text) {
	try {
		return { rules: parseOrThrow(String(text ?? '')) };
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

function parseOrThrow(text) {
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i += 1) {
		for (const rule of UNSUPPORTED) {
			if (rule.test.test(lines[i]) === true) {
				throw new Error('第 ' + (i + 1) + ' 行：不支持' + rule.why);
			}
		}
	}
	const body = [];
	for (let i = 0; i < lines.length; i += 1) {
		const raw = stripComment(lines[i]).replace(/\s+$/, '');
		if (raw.trim() === '') continue;
		body.push({ text: raw, no: i + 1 });
	}
	if (body.length === 0) return [];

	// Top level: only `version` and `rules`.
	let at = 0;
	let version = 0;
	while (at < body.length && indentOf(body[at].text) === 0) {
		const line = body[at];
		const colon = line.text.indexOf(':');
		if (colon < 0) throw new Error('第 ' + line.no + ' 行：顶层应当是 key: value');
		const key = line.text.slice(0, colon).trim();
		const rest = line.text.slice(colon + 1).trim();
		if (key === 'version') version = Number(scalarOf(rest));
		else if (key !== 'rules') throw new Error('第 ' + line.no + ' 行：不认识的顶层键 ' + key);
		at += 1;
		if (key === 'rules') break;
	}
	if (version !== 0 && version !== 1) throw new Error('不支持的规则文件版本 ' + version);
	// `rules:` with nothing after it.
	if (at >= body.length) return [];

	const rules = [];
	while (at < body.length) {
		const line = body[at];
		if (line.text.trim().startsWith('-') === false) {
			throw new Error('第 ' + line.no + ' 行：规则列表的每一项都应以「-」开头');
		}
		const parsed = parseRule(body, at);
		rules.push(parsed.rule);
		at = parsed.next;
	}
	return rules;
}

function indentOf(text) {
	return text.length - text.trimStart().length;
}

/**
 * One `- ` item and everything indented under it.
 *
 * Nesting is decided by INDENT, not by a "which key came last" flag: a rule may write
 * `params` and `tools` in either order, and `action` is both a rule field and a param name
 * (plugin_manager's `action`), so position is the only reliable signal.
 *
 *   - match:              <- rule indent
 *       tools: [...]      <- match indent
 *       params:           <- match indent
 *         action: [...]  <- params indent (a MATCH VALUE, not the rule's action)
 *     action: allow       <- rule indent (this IS the rule's action)
/**
 * One `- ` item and everything indented under it.
 *
 * Nesting is decided by INDENT. `action` is both a rule field and a param name
 * (plugin_manager's `action`), and `tools` / `params` are siblings, so position is the only
 * reliable signal:
 *
 *   - match:              <- rule indent (2)
 *       tools: [...]      <- match child (6)
 *       params:           <- match child (6)
 *         action: [...]   <- params child (8): a MATCH VALUE, not the rule's action
 *     action: allow       <- rule field (4): this IS the rule's action
 *
 * Two invariants keep that honest, and both are enforced rather than assumed:
 *   - a section ends only at a SHALLOWER indent than its children (siblings never end it);
 *   - every rule-level field sits at the same column (a file that parses by accident will
 *     stop parsing the next time someone edits it).
 */
function parseRule(body, start) {
	const head = body[start];
	const ruleIndent = indentOf(head.text);
	const dashAt = head.text.indexOf('-', ruleIndent);
	const restOfFirst = head.text.slice(dashAt + 1).replace(/^\s+/, '');
	const rule = { tools: [], params: {}, action: '', reason: '' };

	/**
	 * The open sections, outermost first: \`{name, childIndent}\`.
	 *
	 * A stack, not one slot: \`params\` closes back into \`match\`, and \`tools\` may be written
	 * after \`params\` — one slot forgot where to return to and treated \`tools\` as a rule
	 * field (found by a test that reordered the two, which is legal YAML).
	 */
	const stack = [];
	/** The column every rule-level field must share. */
	let fieldIndent = -1;

	/** Pop sections whose children are deeper than this line; return the innermost left. */
	const sectionAt = (indent) => {
		while (stack.length > 0) {
			const top = stack[stack.length - 1];
			if (top.childIndent >= 0 && indent < top.childIndent) { stack.pop(); continue; }
			break;
		}
		return stack.length === 0 ? '' : stack[stack.length - 1].name;
	};

	const take = (text, no, indent) => {
		const open = sectionAt(indent);
		const colon = text.indexOf(':');
		if (colon < 0) throw new Error('第 ' + no + ' 行：这里是 key: value');
		const key = text.slice(0, colon).trim();
		const value = text.slice(colon + 1).trim();
		const noteChild = () => {
			const top = stack[stack.length - 1];
			if (top !== undefined && top.childIndent < 0) top.childIndent = indent;
		};
		if (open === 'params') {
			noteChild();
			rule.params[key] = listOf(value);
			return;
		}
		if (open === 'match') {
			noteChild();
			if (key === 'params') { stack.push({ name: 'params', childIndent: -1 }); return; }
			if (key === 'tools') { rule.tools = listOf(value); return; }
			throw new Error('第 ' + no + ' 行：match 下面只能是 tools 或 params，不认识 ' + key);
		}
		// Rule level.
		if (fieldIndent < 0) fieldIndent = indent;
		if (indent !== fieldIndent) {
			throw new Error('第 ' + no + ' 行：缩进不一致（规则字段应统一在 ' + fieldIndent + ' 列，这里是 ' + indent + '）');
		}
		if (key === 'match') { stack.push({ name: 'match', childIndent: -1 }); return; }
		if (key === 'action') { rule.action = scalarOf(value); return; }
		if (key === 'reason') { rule.reason = scalarOf(value); return; }
		throw new Error('第 ' + no + ' 行：不认识的字段 ' + key);
	};

	if (restOfFirst !== '') take(restOfFirst, head.no, dashAt + 2);
	let at = start + 1;
	while (at < body.length) {
		const line = body[at];
		const indent = indentOf(line.text);
		if (indent <= ruleIndent) break;
		take(line.text.trim(), line.no, indent);
		at += 1;
	}
	return { rule, next: at };
}

/**
 * The canonical text of one rule — the thing that gets hashed and stored.
 *
 * Deliberately built from the *parsed contents*, not from the bytes in the file: re-indenting
 * a rule or adding a comment must not produce a new entry in rule-texts.json.
 *
 * @param {object} rule
 * @param {boolean} withReason builtin rules hash behaviour only (their reason lives in code
 *   and moves with the plugin version); a user rule's reason exists nowhere else, so it must
 *   be part of the identity.
 */
export function canonicalRule(rule, withReason) {
	const safe = rule !== null && typeof rule === 'object' ? rule : {};
	const params = {};
	for (const key of Object.keys(safe.params ?? {}).sort()) {
		params[key] = [...(safe.params[key] ?? [])].map(String).sort();
	}
	const body = {
		tools: [...(safe.tools ?? [])].map(String).sort(),
		params,
		action: String(safe.action ?? ''),
	};
	if (withReason === true) body.reason = String(safe.reason ?? '');
	return JSON.stringify(body);
}

/** Stable identity of a rule (or of its behaviour, for builtins). */
export function ruleHashOf(rule, options = {}) {
	const text = canonicalRule(rule, options.withReason !== false);
	return createHash('sha1').update(text).digest('hex').slice(0, 12);
}

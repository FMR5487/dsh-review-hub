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

/** The action parameter a call carries, lower-cased; '' when absent or unparsable. */
function actionOfArgs(argsText) {
	const text = typeof argsText === 'string' ? argsText : '';
	if (text.trim().charAt(0) !== '{') return '';
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
		return typeof parsed.action === 'string' ? parsed.action.trim() : '';
	} catch {
		return '';
	}
}

/** Does one rule accept this call? Parameter values are compared literally. */
function ruleMatches(rule, toolName, argsText) {
	const tools = Array.isArray(rule.tools) ? rule.tools : [];
	if (tools.length > 0 && tools.includes(toolName) === false) return false;
	const params = rule.params ?? {};
	const keys = Object.keys(params);
	if (keys.length === 0) return true;
	let parsed;
	try {
		parsed = JSON.parse(typeof argsText === 'string' && argsText.trim().charAt(0) === '{' ? argsText : '{}');
	} catch {
		return false;
	}
	if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
	for (const key of keys) {
		const wanted = params[key];
		if (Array.isArray(wanted) === false || wanted.length === 0) continue;
		// A parameter the call does not carry cannot satisfy a rule that names it. This is the
		// one place ajnas-policy threw a TypeError instead of answering "no match".
		if (Object.prototype.hasOwnProperty.call(parsed, key) === false) return false;
		const actual = parsed[key];
		const text = typeof actual === 'string' ? actual : JSON.stringify(actual);
		// One wildcard, deliberately: a trailing `*` means "this path and everything under it".
		// Rules are written by hand and read by hand, so a full glob dialect would be a second
		// language to learn for the one case that actually matters — `deny reads of ~/.ssh`.
		const hit = wanted.some(function (value) {
			if (value.endsWith('*') === false) return value === text;
			// `dir/*` must also match `dir` itself, or a rule written for a directory silently
			// misses the one call that names it without a trailing separator.
			const prefix = value.slice(0, -1).replace(/[\\/]+$/, '');
			const plain = text.replace(/\\/g, '/').replace(/[\\/]+$/, '');
			const bare = prefix.replace(/\\/g, '/');
			return plain === bare || plain.startsWith(bare + '/');
		});
		if (hit === false) return false;
	}
	return true;
}

/** Ordering that ignores where a rule sits in the file. deny wins over ask, ask over allow. */
const ACTION_RANK = { deny: 3, ask: 2, allow: 1 };

/**
 * The rule that decides this call, or undefined.
 *
 * Priority is fixed here, not in the file: a `deny` written last still beats an `allow` written
 * first. dsh-permission-rules does the opposite (first match wins, user rules above builtins),
 * which lets one careless line unlock what a builtin denies — the one property this plugin
 * exists to prevent.
 */
export function matchRule(rules, toolName, argsText) {
	const list = Array.isArray(rules) ? rules : [];
	let best;
	for (const rule of list) {
		if (rule === null || typeof rule !== 'object') continue;
		const action = String(rule.action ?? '').toLowerCase();
		if (ACTION_RANK[action] === undefined) continue;
		if (ruleMatches(rule, toolName, argsText) === false) continue;
		if (best === undefined || ACTION_RANK[action] > ACTION_RANK[best.action]) best = Object.assign({}, rule, { action });
	}
	return best;
}

/**
 * Drop rules that name a tool or an action value this machine has never seen.
 *
 * The host exposes no tool registry, so the only evidence available is the ledger. A rule for a
 * tool that has never run is disabled and reported rather than kept as a rule that silently
 * never fires — which is what dsh-permission-rules does and what costs hours to find.
 *
 * @param {object[]} rules parsed rules
 * @param {{tools: string[], actions: Record<string, string[]>}} seen what the ledger proves exists
 * @returns {{rules: object[], rejected: {rule: object, why: string}[]}}
 */
export function resolveRules(rules, seen) {
	const list = Array.isArray(rules) ? rules : [];
	const tools = new Set(Array.isArray(seen?.tools) ? seen.tools : []);
	const actions = seen?.actions !== null && typeof seen?.actions === 'object' ? seen.actions : {};
	const kept = [];
	const rejected = [];
	for (const rule of list) {
		const names = Array.isArray(rule?.tools) ? rule.tools : [];
		const missingTool = names.find((name) => tools.has(name) === false);
		if (missingTool !== undefined) {
			rejected.push({ rule, why: '工具 ' + missingTool + ' 在这台机器上从没出现过' });
			continue;
		}
		let bad;
		for (const name of names) {
			const known = Array.isArray(actions[name]) ? actions[name] : [];
			const wanted = rule.params?.action;
			if (Array.isArray(wanted) === false) continue;
			for (const value of wanted) {
				if (known.includes(value) === false) bad = name + ' ' + value;
			}
		}
		if (bad !== undefined) {
			rejected.push({ rule, why: '动作 ' + bad + ' 从来没出现过' });
			continue;
		}
		kept.push(rule);
	}
	return { rules: kept, rejected };
}

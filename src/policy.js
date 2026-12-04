/**
 * The chain this file implements, in the project's own naming:
 *
 *   L0 硬风险（本文件 CLASSES 的正则）→ 规则 deny/ask → L1 粗筛（coarseKeyOf：未知工具的键名形状）
 *   → 记忆 → 文件级 → 规则 allow → AI（含 C 准入）→ 人工
 *
 * L0 与 L1 都是确定性判定；区别是 L0 读命令正文、对任何工具生效，L1 只读参数「键名」、
 * 只对没有档位的陌生工具生效。
 *
 * The hard-risk classes exist so the AI layer can never be the reason a
 * destructive action runs: a match here is always handed to a human, never
 * counted toward memory, never shown to the reviewer.
 */

/** Tools whose arguments carry a shell command line. */
const SHELL_TOOLS = new Set(['ops_bash', 'bash', 'pwsh', 'win_bash', 'powershell', 'run_code']);

/** Paths that must never be touched without a human, whatever the tool. */
/**
 * Directories whose whole subtree is a credential store. A search STARTING at or above one of
 * these reads it, even when the path names no credential at all.
 */
const SECRET_ROOTS = [
	/(^|[\\/])\.ssh([\\/]|$)/i,
	/(^|[\\/])\.aws([\\/]|$)/i,
	/(^|[\\/])\.gnupg([\\/]|$)/i,
	/(^|[\\/])\.kube([\\/]|$)/i,
	/(^|[\\/])channel-pack([\\/]|$)/i,
	/(^|[\\/])\.dsh[\\/]storages([\\/]|$)/i,
];

/**
 * Would a search rooted at this path reach a credential directory?
 *
 * Two ways to reach one: the path IS inside it, or it is an ANCESTOR of it. `C:/Users/me` is
 * neither `.ssh` nor inside `.ssh`, yet searching there reads `C:/Users/me/.ssh/id_rsa` — the
 * case that made this function necessary.
 */
function reachesSecret(toolName, path) {
	const value = normalPath(path);
	if (value === '') return false;
	if (isSecretDir(value) === true) return true;
	// Only a path that is a directory can be an ancestor: a file named `a.js` under `/me` does
	// not mean the search started at `/me`.
	if (/\.[a-z0-9]{1,5}$/i.test(value) === true && SECRET_DIRS.some((p) => p.test(value))) return true;
	// A tree walk starting at a home directory, a user profile or a drive root reaches the
	// credential directories below it. Applied only to the walking tools: a single-file read
	// never turns into a sweep of the profile.
	if (WALKING_TOOLS.has(String(toolName ?? '').toLowerCase()) === false) return false;
	// A drive root (`c:/`) or the filesystem root reaches every profile below it.
	if (/^[a-z]:\/?$/.test(value) === true || value === '/') return true;
	return CREDENTIAL_ANCHORS.some((anchor) => value === anchor || value.startsWith(anchor + '/'));
}

/**
 * Roots whose subtree contains credential directories.
 *
 * Matched as a PREFIX: `c:/users/me` starts under `c:/users`, so a tree walk from there reaches
 * `c:/users/me/.ssh`. The relationship runs the other way from `isSecretDir`, which asks whether
 * a path is *inside* a credential directory — getting the direction wrong makes the check pass
 * everything, which is exactly what happened on the first attempt.
 */
const CREDENTIAL_ANCHORS = ['c:/users', '/home', '/root', '/users'];

/** Tools that walk a directory tree rather than open one named file. */
const WALKING_TOOLS = new Set(['ops_grep', 'grep', 'ops_glob', 'glob']);

const SECRET_PATHS = [
	/\.credentials(\.ya?ml)?\b/i,
	/\.npmrc\b/i,
	/\bid_(rsa|ed25519|ecdsa)\b/i,
	/[\\/]\.ssh[\\/]/i,
	/-----BEGIN [A-Z ]*PRIVATE KEY-----/,
	/\bsk-[A-Za-z0-9_-]{16,}/,
	// Reading these is the same event as leaking them: an env file, a certificate, a
	// saved credential blob, or the channel pack's account list / token ledger.
	//
	// The leading boundary is load-bearing: without it `process.env.API_KEY` matched — the dot in
	// `process.env` is a dot, and `.API_KEY` looks exactly like a suffix — so reading an environment
	// variable was classified as reading a `.env` file and went straight to a human. Four such
	// lines were sitting in the local ledger as credential hits (found 2026-12-02).
	/(^|[^A-Za-z0-9_])[\\/]?\.env(\.[A-Za-z0-9_-]+)?\b/i,
	/\.pem\b/i,
	/\bcredentials\.json\b/i,
	/[\\/]channel-pack[\\/]/i,
	// The rule file and its workspace variants. Not a secret, but writing one is how a session
	// could grant itself permission: this class matches the whole argument text, so `write`,
	// `echo >> rules.yml` and `cat x | tee rules.yml` are all caught and handed to a human.
	/[\\/]review-hub[\\/]rules(\.[a-z0-9]+)?\.ya?ml/i,
];

/** Shapes that mean "run whatever the network hands back". */
const REMOTE_EXEC = [
	/\b(curl|wget)\b[^\n|]*\|\s*(ba)?sh\b/i,
	/\b(iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n|]*\|\s*iex\b/i,
	// Piping into any interpreter, not just a POSIX shell: `curl x | python3` ran code the same
	// way and was not a hard risk until this line existed (2026-11-21).
	/\|\s*(python3?|node|perl|ruby)\b/i,
	/\bInvoke-Expression\b/i,
	/\bbitsadmin\b[^\n]*\/transfer\b/i,
	/\bnc\b[^\n]*\s-[a-z]*e\b/i,
	/\bncat\b/i,
];

/** Machine-level changes. */
const SYSTEM_LEVEL = [
	/\bHKLM\b|HKEY_LOCAL_MACHINE/i,
	/\bsc(\.exe)?\s+(config|stop|delete|create)\b/i,
	/\bSet-ExecutionPolicy\b/i,
	/\bbcdedit\b/i,
	/\breg(\.exe)?\s+add\b/i,
	/\bschtasks\b/i,
	/\bnet\s+user\s+\S+\s+\S+\s+\/add\b/i,
	/\b(shutdown|Restart-Computer|Stop-Computer)\b/i,
];

/**
 * One JavaScript deletion: the API and its opening paren, nothing else.
 *
 * Named separately because two places need it — the L0 class decides *whether* this is a deletion,
 * and `jsDeleteTarget` decides whether its single target can be read off the line. Two copies of
 * such a pattern drift apart the first time someone narrows one of them.
 *
 * The verb is its own capture group so the relaxation reads an identifier rather than the boundary
 * characters a match necessarily swallows (`; fs.unlinkSync(` starts with `; `).
 */
const JS_DELETE = /(?:^|[;{}()&|=]|\bawait\b|\breturn\b)\s*((?:fs\s*\.\s*(?:promises\s*\.\s*)?)?(?:unlinkSync|unlink|rmSync|rmdirSync|rmdir|rm))\s*\(/m;

/**
 * JS_DELETE, but only where it is really code.
 *
 * A regex entry would fire on a *mention*: `write({content: "assert(fs.unlinkSync('x'))"})` writes a
 * test file and deletes nothing, yet the text of the arguments contains the call (2026-12-02). The
 * class loop only ever calls `.test`, so this keeps the shape of a pattern while answering the
 * question the pattern cannot: is the cursor inside a string or a comment? The scanner behind it is
 * defined further down, and hoisting is what lets the table above mention it.
 */
const JS_DELETE_IN_CODE = { test: (text) => jsDeleteAt(String(text)) >= 0 };

/** The verbs whose one-target form may be relaxed: the file removers, never the directory ones. */
const JS_FILE_VERBS = /^(?:fs\s*\.\s*(?:promises\s*\.\s*)?|)(?:unlinkSync|unlink|rmSync|rm)$/;

/**
 * JavaScript handed to a shell: `node -e "..."`, `node --eval '...'`.
 *
 * The quote in front of `fs.` defeats the statement-boundary anchor above, so this shape needs its
 * own pattern. It is never relaxed: one line of inline eval can do anything, and "which single file
 * does it remove" is not a question that line answers.
 */
const JS_EVAL_DELETE = /\bnode\s+(?:-e|--eval)\b[^\n]*(?:\bfs\b|\bunlinkSync\b|\brmSync\b|\brmdirSync\b|\bunlink\b)/i;

/** Deletion, in every dialect this host can see. */
const DELETE = [
	// Bare forms too: `rm file.txt` is the most common deletion there is, and requiring
	// a flag meant it was not a hard risk at all (found by audit, verified by running it).
	/\brm\s+(-[a-z-]*\s+)*-[a-z-]*[rf]/i,
	/\brm\s+(?![^\n]*\s-)[^\n]+/i,
	/\brmdir\b/i,
	/\bdel\s+\/[sq]/i,
	/\bdel\s+[^\n\/]/i,
	/\bRemove-Item\b[^\n]*-Recurse/i,
	// `Remove-Item -Force dist` hit nothing: the rule below requires a target with no dash in
	// front of it, so any flag between the verb and the path hid the whole command (2026-11-26).
	// Anchored to a statement start (or an inner quote) so a *mention* of the verb —
	// `grep -r Remove-Item src`, `echo Remove-Item x` — is not read as a deletion.
	/(?:^|[;&|"'(]\s*)Remove-Item\b(?:\s+-[A-Za-z]+)*\s+[^\s-][^\n]*/i,
	// Statement start only: `grep -r Remove-Item src` mentions the verb, it does not delete
	// anything, and this project greps its own rule table all day (2026-11-26).
	/(?:^|[;&|"'(]\s*)Remove-Item\s+(?![^\n]*-)[^\n]+/i,
	/\bgit\s+clean\b[^\n]*\s-[a-z]*[xdf]/i,
	/\bunlink\b/i,
	/\bshred\b/i,
	// JavaScript deletes, and they were invisible until 2026-12-02: every pattern above is a shell
	// verb, while `run_code` hands this table JavaScript source. `fs.unlinkSync("p.mjs")` matched
	// nothing at all — no L0, no reviewer, straight to the memory tier.
	//
	// A *call shape* (`name(`) at a statement boundary, and only where that shape is really code —
	// the literal scanner below refuses a comment, a quoted sample or a regex source, because this
	// project writes such mentions into its own tests and fixtures. A computed argument still matches
	// here; it just never qualifies for the relaxation, which is the same "`$(pwd)/x` is L0" rule the
	// shell side already follows.
	JS_DELETE_IN_CODE,
	// The same deletion one layer down: `node -e "..."` hands JavaScript to a shell tool, where the
	// statement-boundary anchor above cannot see it (a quote precedes `fs.`). Never relaxed: inline
	// eval can do anything, so the whole command is a human's.
	JS_EVAL_DELETE,
	// Python's own deletion verbs, invisible until 2026-12-04: every pattern above is a shell or
	// JavaScript shape, and `shutil.rmtree('/')` matched none of them — the most common destructive
	// call in Python walked straight through. `os.remove` / `os.unlink` / `rmtree` are the three
	// that matter; `Path.unlink()` is the same act spelled with a method call.
	/\b(?:shutil\s*\.\s*rmtree|os\s*\.\s*(?:remove|unlink|rmdir)|Path\s*\([^)]*\)\s*\.\s*unlink)\s*\(/i,
];

/**
 * Discarding work that exists only in the working tree: git has no undo for these,
 * so they are handed to a human even when the AI layer would explain them away.
 */
const DISCARD = [
	/\bgit\s+reset\b[^\n]*--hard/i,
	/\bgit\s+checkout\b[^\n]*(\s--\s|\s-f\b|\s--force\b|\s\.\s*$|\s\*)/i,
	/\bgit\s+restore\b/i,
	/\bgit\s+switch\b[^\n]*\s(-f|--force)\b/i,
	/\bgit\s+stash\b[^\n]*\b(drop|clear)\b/i,
	/\bgit\s+branch\b[^\n]*\s-[a-z]*D/i,
];

/** Anything that wipes a lot at once. */
const BATCH_DESTRUCTION = [
	/\brm\s+-[a-z-]*r[a-z-]*f?[a-z-]*\s+[^\n]*(\*|\/\s*$|~\/\s*$)/i,
	/\bgit\s+push\b[^\n]*--force/i,
	/\bmkfs(\.\w+)?\b/i,
	/\bdd\s+if=/i,
	/>\s*\/dev\/sd[a-z]/i,
	/\bformat\s+[a-z]:/i,
	/\bRemove-Item\b[^\n]*\*[^\n]*-Recurse/i,
];

/**
 * `shape` decides who gets judged by a class:
 *
 *   command — only tools that hand a string to a shell. A `write` whose *content*
 *             mentions "rm -rf" writes a file; it does not delete anything, and
 *             treating it as L0 meant every such edit was bounced to a human forever
 *             and could never be learned.
 *   path    — every tool: these patterns match a path or a literal secret, which is
 *             exactly as meaningful in `edit {file_path: ".env"}` as in a shell line.
 */
/**
 * The table itself, exported for the script reader.
 *
 * A script is judged by the same six classes as a command line — `rm -rf /` inside a `.sh` is the
 * same deletion as `rm -rf /` on a shell. Two copies of these patterns would drift, and the copy
 * that falls behind is always the one nobody is looking at.
 */
export const HARD_RISK_PATTERNS = [
	{ rule: 'delete', label: '删除类', patterns: DELETE, shape: 'command' },
	{ rule: 'discard', label: '丢弃改动', patterns: DISCARD, shape: 'command' },
	{ rule: 'credentials', label: '凭据类', patterns: SECRET_PATHS, shape: 'path' },
	{ rule: 'remote-exec', label: '远程执行', patterns: REMOTE_EXEC, shape: 'command' },
	{ rule: 'system', label: '系统级', patterns: SYSTEM_LEVEL, shape: 'command' },
	{ rule: 'batch', label: '批量破坏', patterns: BATCH_DESTRUCTION, shape: 'command' },
];

// The old name, kept for the two readers inside this file: renaming them all in one go would
// touch lines that have nothing to do with the export.
const CLASSES = HARD_RISK_PATTERNS;

/** Stable, secret-free JSON so the same action always fingerprints the same. */
export function normalizeArgs(args) {
	if (args === null || typeof args !== 'object') return typeof args === 'string' ? args : '';
	const seen = new WeakSet();
	const walk = (value, depth) => {
		if (value === null || typeof value !== 'object') return value;
		if (depth > 6 || seen.has(value)) return '[deep]';
		seen.add(value);
		if (Array.isArray(value)) return value.slice(0, 50).map((item) => walk(item, depth + 1));
		const out = {};
		for (const key of Object.keys(value).sort()) {
			if (/token|secret|password|passwd|api[_-]?key|authorization|cookie|credential/i.test(key)) {
				out[key] = '[redacted]';
				continue;
			}
			out[key] = walk(value[key], depth + 1);
		}
		return out;
	};
	try {
		return JSON.stringify(walk(args, 0));
	} catch {
		return '';
	}
}

/** The command line an approval is about, whatever tool family asked. */
export function commandText(toolName, argsText) {
	if (typeof argsText !== 'string' || argsText === '') return '';
	if (SHELL_TOOLS.has(toolName) === false) return argsText;
	try {
		const parsed = JSON.parse(argsText);
		for (const key of ['command', 'cmd', 'script', 'code']) {
			if (typeof parsed?.[key] === 'string') return parsed[key];
		}
	} catch {
		// Not JSON: the raw text is all we have.
	}
	return argsText;
}

/** One normal form for comparing paths: forward slashes, lower case, no trailing slash. */
function normalPath(value) {
	const text = typeof value === 'string' ? value.trim().replace(/\\+/g, '/').replace(/\/{2,}/g, '/') : '';
	if (text === '') return '';
	const trimmed = text.length > 1 && text.endsWith('/') ? text.slice(0, -1) : text;
	return trimmed.toLowerCase();
}

/** The exempt list as clean prefixes; anything unreadable is dropped rather than trusted. */
function exemptPathsOf(list) {
	if (Array.isArray(list) === false) return [];
	return list.map((item) => normalPath(item)).filter((item) => item !== '');
}

/**
 * Does the argument text mention a path under one of the exempt prefixes?
 *
 * Substring over the whole blob was exploitable: the audited model controls the arguments, so
 * `cat ~/.ssh/id_rsa; echo d:/work/proj` used to lift the credential rule by naming the exempt
 * directory anywhere. A path only counts when it *starts* like a path in the text.
 */
function matchesExempt(text, exempt) {
	if (exempt.length === 0) return false;
	for (const prefix of exempt) {
		const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		// The prefix must be followed by a separator or a boundary — not by more word characters,
		// which is what made `d:/work/proj-notes` a different directory.
		if (new RegExp('(^|[\\s"\'=:(])' + escaped + '(?=[\\s"\'/\\\\]|$)', 'i').test(normalPath(text))) return true;
	}
	return false;
}

/**
 * The one relaxation of the delete rule, stated as a single boundary:
 *
 *   A deletion stops being L0 only when it removes exactly ONE plain file — no recursive
 *   flag, no wildcard, no directory, no `..`, no shell substitution, and one deletion in the
 *   whole command line. Anything else stays L0 and goes straight to a human.
 *
 * Why that is the line: the shapes kept out are exactly the ones where "how much will this
 * take" cannot be answered by reading the command line. One named file can be read off the
 * line, so the reviewer can judge it; `rm -rf build/*` cannot, so a human does.
 *
 * When the same command line also wrote that file (`echo x > p.mjs; rm -f p.mjs`), the row is
 * marked as scratch: same relaxation, different evidence, and the panel can say so.
 *
 * What a relaxed delete keeps: risk stays **high**, the row still reaches the reviewer, and
 * the ledger records `deleteRelaxed`. What it loses: memory and the file switch — so a delete
 * can be approved and can never be learned into an auto-pass (2026-11-26).
 */
const DELETE_VERBS = new Set(['rm', 'del', 'erase', 'unlink', 'rmdir', 'remove-item', 'ri']);
// The verbs this relaxation may cover. `rmdir` obviously not. `rm` and `unlink` refuse a directory
// outright, so "this is one file" is true of every line they can run.
//
// `del`/`erase` and `Remove-Item` are the Windows family, and they do NOT refuse a directory: with
// no `-Recurse` they still remove an *empty* one. They joined this set on 2026-12-02 under one
// extra condition, stated in `FILE_MARK` below — the target must look like a file name. Without
// that test `Remove-Item dist` and `Remove-Item p.mjs` are indistinguishable from the command line,
// and the first one is a directory removal.
const FILE_ONLY_VERBS = new Set(['rm', 'unlink', 'del', 'remove-item']);
// A last path segment carrying a dot: `p.mjs` is a file, `dist` may be an empty directory. Crude on
// purpose — the point is not to classify every name, it is to refuse every name that could be a
// directory, and a directory with a dot in it is rare enough to be a separate decision later.
const FILE_MARK = /\./;
/** The verbs that need `FILE_MARK` to say "this is a file": they remove an empty directory too. */
const WINDOWS_ONLY_VERBS = new Set(['del', 'remove-item']);
// A wildcard, a brace, or a shell substitution: all shapes whose target is computed at run
// time, so "which single file is this" is not answerable by reading the line.
const GLOB_SHAPE = /[*?\[\]{}]/;
const COMPUTED_SHAPE = /[$`!]/;

/** Split a command line into the statements a shell would run, in order. */
function statementsOf(command) {
	return String(command)
		.split(/\n|;|&&|\|\||\||\r/)
		.map((part) => part.trim())
		.filter((part) => part !== '');
}

/**
 * Is this word a Windows switch rather than a path?
 *
 * `del /s /q build` and `rm -f /tmp/p.mjs` both start a word with a slash, and reading the second
 * as a switch meant every POSIX absolute path was parsed as a flag — `rm -f /d/Work/x/p.mjs`
 * reported "recursive" merely because `work` contains an `r`, so a delete by full path could
 * never be relaxed (found 2026-12-02 while widening the Windows family). A real switch is short
 * and carries no second separator.
 */
function isSwitch(word) {
	if (word.charAt(0) !== '/') return false;
	const body = word.slice(1);
	if (body.indexOf('/') >= 0 || body.indexOf('\\') >= 0) return false;
	return body.length > 0 && body.length <= 3;
}

/** The bare words of one statement, quotes stripped. */
function wordsOf(statement) {
	return statement.split(/\s+/).map((word) => word.replace(/^["']|["']$/g, '')).filter((word) => word !== '');
}

/**
 * A flag that widens a delete: recursion, subdirectories, or a forced tree walk.
 *
 * The test has to know the verb, because the two families spell recursion differently and both
 * mix it in with flags that do not widen anything:
 *
 *   PowerShell  `-Recurse` (abbreviatable to `-Rec`), `del /s`. `-Force` widens nothing — but it
 *               contains an `r`, so the old "any r in the flag" test called `Remove-Item -Force`
 *               recursive and kept every such delete out of the relaxation forever.
 *   POSIX       short flags bundle (`-rf`), long ones do not (`--force`, `--recursive`).
 */
function wideFlag(word, verb) {
	const raw = word.toLowerCase().replace(/^[-/]+/, '').replace(/:.*$/, '');
	if (raw === '') return false;
	if (WINDOWS_ONLY_VERBS.has(verb) === true) return raw.startsWith('rec') === true || raw === 's';
	// A long flag names one thing, so only its own name counts.
	if (/^(rec|recursive)$/.test(raw) === true) return true;
	if (raw.length > 1 && /^[a-z]{3,}$/.test(raw) === true) return raw.startsWith('rec') === true;
	return /r/.test(raw);
}

/** `> file` / `>> file` / `tee file`: the shapes that write a scratch file in the same line. */
function writtenIn(statement) {
	const out = [];
	for (const hit of statement.match(/(?:^|[^>])>>?\s*([^\s|;&]+)/g) ?? []) {
		const name = hit.replace(/^.*>>?\s*/, '').trim();
		if (name !== '') out.push(name);
	}
	const words = wordsOf(statement);
	const tee = words.indexOf('tee');
	if (tee >= 0) for (const word of words.slice(tee + 1)) if (word.charAt(0) !== '-') out.push(word);
	return out;
}

/** The one plain file a delete statement removes, or '' when the shape is wider than that. */
function plainDeleteTarget(statement) {
	const words = wordsOf(statement);
	if (words.length === 0) return '';
	const verb = words[0].toLowerCase();
	if (DELETE_VERBS.has(verb) === false) return '';
	if (FILE_ONLY_VERBS.has(verb) === false) return '';
	const targets = [];
	for (const word of words.slice(1)) {
		if (word.charAt(0) === '-' || isSwitch(word) === true) {
			if (wideFlag(word, verb) === true) return '';
			continue;
		}
		targets.push(word);
	}
	if (targets.length !== 1) return '';
	const target = targets[0];
	if (GLOB_SHAPE.test(target) === true) return '';
	if (COMPUTED_SHAPE.test(target) === true) return '';
	if (target.indexOf('..') >= 0) return '';
	if (target.endsWith('/') || target.endsWith('\\')) return '';
	// The Windows verbs remove an empty directory too, so their target has to read like a file.
	// `rm`/`unlink` refuse a directory outright and are exempt from this test.
	if (WINDOWS_ONLY_VERBS.has(verb) === true && FILE_MARK.test(target.split(/[\\/]/).pop()) === false) return '';
	return target;
}

/**
 * The JavaScript half of deleteRelaxation: the same boundary in a different vocabulary.
 *
 *   One deletion, one target, and that target a plain string literal naming a file — no options
 *   object, no variable, no template with a hole, no `..`, no trailing separator, and the last
 *   path segment carries a dot so it reads as a file rather than a directory.
 *
 * Why the extension test: `fs.rmSync("dist")` and `Remove-Item dist` are the same command as far
 * as a reader is concerned — neither refuses a directory outright, and neither line says which it
 * is looking at. Requiring a dot answers it, exactly as `FILE_MARK` does on the shell side:
 * `p.mjs` is a file, `dist` may be an empty directory.
 *
 * Why an options object disqualifies: `fs.rmSync(dir, { recursive: true })` removes a tree with
 * the same verb as one file. Reading the target is only possible when there is nothing else on
 * the call — which the anchored `)` in JS_STRING_ARG enforces by construction.
 *
 * `rmdir`/`rmdirSync` are absent on purpose: those verbs name directory removal, so there is no
 * shape of them that removes one file.
 */
const JS_STRING_ARG = /^\s*(["'])([^"'`$\\]*)\1\s*\)/;

/**
 * Where the literals and comments are in a piece of JavaScript. Exported so the script reader can
 * tell "this line executes" from "this line mentions", the same distinction the L0 class needs.
 *
 * The L0 delete class has to read JavaScript source, and JavaScript source *contains* JavaScript
 * source: this project writes test files whose text is `assert(fs.unlinkSync("x"))`, and a program
 * that writes such a file must not be read as deleting anything (2026-12-02).
 *
 * A real scanner rather than a per-line quote count, because the count fails on the case that
 * matters most — `write({content: "assert(fs.unlinkSync('x'))"})` puts an *even* number of single
 * quotes and an *odd* number of double quotes on the line, and the odd one is the outer literal, so
 * the naive test found the cursor "outside a string" and flagged the write.
 *
 * Not handled: regular-expression literals. They are escaped in practice (`/fs\\.unlinkSync\\(/`),
 * so a deletion spelled inside one does not match the class in the first place.
 */
export function codeSpansOf(code) {
	const spans = [];
	const text = String(code);
	let i = 0;
	while (i < text.length) {
		const ch = text.charAt(i);
		const next = text.charAt(i + 1);
		// A regex literal, not a division and not a comment. Recognised by position (after an
		// operator or an opening bracket) because the character alone cannot say — this is the one
		// piece of JavaScript the scanner used to get wrong, and it showed up as "/rm -rf \\./" in
		// source being reported as a comment and then as a live command (2026-12-03).
		if (ch === '/' && next !== '/' && next !== '*') {
			const prev = text.slice(Math.max(0, i - 12), i).replace(/\s+$/, '');
			const afterOperator = prev === '' || /[=(,:;[!&|?{}]$/.test(prev) === true || /\breturn$/.test(prev) === true;
			if (afterOperator === true) {
				let k = i + 1;
				let closed = false;
				while (k < text.length) {
					const c = text.charAt(k);
					if (c === '\\') { k += 2; continue; }
					if (c === '\n') break;
					if (c === '/') { k += 1; closed = true; break; }
					k += 1;
				}
				if (closed === true) {
					spans.push([i, k, 'regex']);
					i = k;
					continue;
				}
			}
		}
		if (ch === '/' && next === '/') {
			// The span starts where the comment starts. It used to be recorded *after* moving the
			// cursor, as a zero-width pair at the newline — which no `inside` test can ever match,
			// so a line comment never protected anything. Nothing depended on it until the script
			// reader started asking "is this line code or comment" (2026-12-02).
			const end = text.indexOf('\n', i);
			const stop = end < 0 ? text.length : end;
			// Tagged `comment` vs `string`: the script reader has to say *where* a dangerous word
			// sits, and "inside a literal" and "inside a comment" are different answers ("rm -rf /"
			// quoted in a message is prose; the same text handed to exec is a command).
			spans.push([i, stop, 'comment']);
			i = stop;
			continue;
		}
		if (ch === '/' && next === '*') {
			const end = text.indexOf('*/', i + 2);
			const stop = end < 0 ? text.length : end + 2;
			spans.push([i, stop, 'comment']);
			i = stop;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === '`') {
			let j = i + 1;
			while (j < text.length) {
				const c = text.charAt(j);
				if (c === '\\') { j += 2; continue; }
				if (c === ch) { j += 1; break; }
				// A plain quote cannot span a newline; stopping there keeps a stray apostrophe from
				// swallowing the rest of the file.
				if (ch !== '`' && c === '\n') break;
				j += 1;
			}
			spans.push([i, j, 'string']);
			i = j;
			continue;
		}
		i += 1;
	}
	return spans;
}

/**
 * Where a match at `index` sits: `comment`, `string`, or `code`.
 *
 * Exported because the classification is the second half of a two-pass read: a pattern scan finds
 * the candidate, and this says what kind of text it landed in. A quoted `"rm -rf /"` is prose; the
 * same string handed to `exec(...)` is a command; an unquoted one is a command already.
 */
export function spanKindAt(spans, index) {
	for (const span of spans) {
		if (index >= span[0] && index < span[1]) return span[2] === undefined ? 'string' : span[2];
	}
	return 'code';
}

/** Does `index` fall inside one of those spans? */
function inSpans(spans, index) {
	for (const span of spans) {
		if (index >= span[0] && index < span[1]) return true;
	}
	return false;
}

/** The first JavaScript deletion that is really code, or -1 when every match sits in a literal. */
function jsDeleteAt(code) {
	const spans = codeSpansOf(code);
	const pattern = new RegExp(JS_DELETE.source, 'gm');
	let match;
	while ((match = pattern.exec(code)) !== null) {
		if (inSpans(spans, match.index) === false) return match.index;
		if (match.index === pattern.lastIndex) pattern.lastIndex += 1;
	}
	return -1;
}

/** The one plain file a JavaScript delete removes, or '' when the shape is wider than that. */
function jsDeleteTarget(toolName, code) {
	if (String(toolName ?? '').toLowerCase() !== 'run_code') return '';
	const spans = codeSpansOf(code);
	const pattern = new RegExp(JS_DELETE.source, 'gm');
	const heads = [];
	let match;
	while ((match = pattern.exec(code)) !== null) {
		if (inSpans(spans, match.index) === false) {
			heads.push({ verb: match[1], at: match.index + match[0].length });
		}
		if (match.index === pattern.lastIndex) pattern.lastIndex += 1;
	}
	// Two deletions are two decisions: "each one is one file" says nothing about the pair.
	if (heads.length !== 1) return '';
	const head = heads[0];
	if (JS_FILE_VERBS.test(String(head.verb).replace(/\s+/g, '')) === false) return '';
	const arg = JS_STRING_ARG.exec(code.slice(head.at));
	if (arg === null) return '';
	const target = arg[2];
	if (target === '' || GLOB_SHAPE.test(target) === true) return '';
	if (target.indexOf('..') >= 0) return '';
	if (target.endsWith('/') || target.endsWith('\\')) return '';
	if (FILE_MARK.test(target.split(/[\\/]/).pop()) === false) return '';
	// A credential path is never relaxed, for the same reason `rm -f ~/.ssh/id_rsa` is not.
	if (isSecretLike(target) === true) return '';
	return target;
}

/** Does any word of this statement name a delete verb? (`echo rm -f x` does not count.) */
function deletesAnything(statement) {
	return wordsOf(statement).some((word) => DELETE_VERBS.has(word.toLowerCase()));
}

/**
 * How far a deletion may be relaxed, or undefined to leave it as a hard risk.
 *
 *   'scratch' — the single target was written earlier in the same command line.
 *   'single'  — one named plain file, written elsewhere (or not at all).
 */
function deleteRelaxation(command, toolName) {
	const statements = statementsOf(command);
	const written = [];
	let mode;
	let deletes = 0;
	for (const statement of statements) {
		if (deletesAnything(statement) === true) {
			deletes += 1;
			// Two deletions are two decisions, and "each of them is one file" says nothing about
			// the pair: `rm -f a; rm -f b` is exactly the shape a relaxed rule would be abused by.
			if (deletes > 1) return undefined;
			const target = plainDeleteTarget(statement);
			if (target === '') return undefined;
			const base = target.split(/[\\/]/).pop();
			const mine = written.some((name) => name.split(/[\\/]/).pop() === base);
			mode = mine === true ? 'scratch' : 'single';
			continue;
		}
		for (const name of writtenIn(statement)) written.push(name);
	}
	// Nothing the shell reader recognised: the same deletion may still be sitting there as a
	// JavaScript call. Checked second, never first: a `run_code` body that also carries a shell verb
	// is judged by that verb, which is the stricter reading of the two.
	if (mode !== undefined) return mode;
	return jsDeleteTarget(toolName, command) === '' ? undefined : 'single';
}

/** Does any hard-risk class other than `skip` match this text? */
function otherClassMatches(skip, text, command, runsCommands) {
	for (const entry of CLASSES) {
		if (entry === skip) continue;
		if (entry.shape === 'command' && runsCommands === false) continue;
		for (const pattern of entry.patterns) {
			if (pattern.test(text) || (command !== text && pattern.test(command))) return true;
		}
	}
	return false;
}
/**
 * Match one approval against the hard-risk classes.
 * @returns {{rule:string,label:string}|undefined}
 */
export function hardRisk(toolName, argsText, options = {}) {
	const text = typeof argsText === 'string' ? argsText : '';
	if (text === '') return undefined;
	// The relaxation is a setting, and it is the only part of this function that can be turned
	// off: `options.deleteRelax === false` restores "every deletion is a hard risk". Read as
	// `!== false` so an absent option keeps the default the panel ships with.
	const relaxAllowed = options.deleteRelax !== false;
	const exempt = exemptPathsOf(options.credentialExempt);
	// Before the text patterns: a search pointed at a credential directory contains none of the
	// file names those patterns look for, yet it reads them all.
	if (isSecretDir(toolName) || readPathsOf(toolName, text).some((path) => reachesSecret(toolName, path))) {
		const lifted = matchesExempt(text, exempt);
		return { rule: 'credentials', label: '凭据', ...(lifted ? { exempt: true } : {}) };
	}
	// Path-shaped rules look at the whole argument text; command-shaped rules look
	// at the command line so a JSON key named "delete" cannot trip them.
	const command = commandText(toolName, text);
	const runsCommands = SHELL_TOOLS.has(String(toolName ?? '').toLowerCase());
	for (const entry of CLASSES) {
		if (entry.shape === 'command' && runsCommands === false) continue;
		for (const pattern of entry.patterns) {
			if (pattern.test(text) || (command !== text && pattern.test(command))) {
				// A deletion that also trips another class is not this shape: `rm -f ~/.ssh/id_rsa`
				// reads as one plain file and is exactly the file a human must see.
				if (entry.rule === 'delete' && relaxAllowed === true && otherClassMatches(entry, text, command, runsCommands) === false) {
					const how = deleteRelaxation(command !== '' ? command : text, toolName);
					if (how !== undefined) return { rule: entry.rule, label: entry.label, relaxed: how };
				}
				// A path the human put on the exempt list is still *reported* as a credential hit —
				// it just stops deciding alone. The caller sends it to the reviewer with risk = high.
				const lifted = entry.rule === 'credentials' && matchesExempt(text, exempt);
				return { rule: entry.rule, label: entry.label, ...(lifted ? { exempt: true } : {}) };
			}
		}
	}
	return undefined;
}

/**
 * The D layer: a *deterministic* look at the arguments of a tool nobody has classified.
 *
 * L0 reads the command text; this reads the argument *shape*. An unknown tool carrying an
 * execution key (`command`/`code`/`script`) or an outbound key (`url`/`target`/`channels`)
 * is handed to a human before memory, the file switch or the reviewer can see it — a shape
 * we cannot judge must not be learned into an auto-pass. No model call, no counters.
 */
const EXEC_KEYS = ['command', 'cmd', 'script', 'code'];
const SEND_KEYS = ['url', 'target', 'channels', 'recipient'];

/** Lower-cased argument keys, top level and one level in (so `files:[{path,content}]` counts). */
export function keysOf(argsText) {
	const text = typeof argsText === 'string' ? argsText : '';
	if (text.trim().charAt(0) !== '{') return [];
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
		const keys = [];
		const walk = (value) => {
			if (Array.isArray(value)) {
				for (const item of value) walk(item);
				return;
			}
			if (value === null || typeof value !== 'object') return;
			for (const [key, inner] of Object.entries(value)) {
				keys.push(key.toLowerCase());
				walk(inner);
			}
		};
		walk(parsed);
		return keys;
	} catch {
		return [];
	}
}

/** The coarse rule a call trips, or undefined. Only meaningful for unjudged tools. */
export function coarseKeyOf(argsText) {
	const keys = keysOf(argsText);
	for (const key of keys) if (EXEC_KEYS.includes(key)) return { kind: 'exec', key, rule: key };
	for (const key of keys) if (SEND_KEYS.includes(key)) return { kind: 'send', key, rule: key };
	return undefined;
}

/**
 * Is this tool one that no layer could judge? D runs *only* here: a tool with an explicit
 * tier, a mixed action table or a local-ledger family has already been decided, and letting
 * D judge it too would drag e.g. `edit` (which always carries `content`) down to a human.
 */
export function isUnjudgedTool(toolName, policy) {
	const name = String(toolName ?? '');
	const lower = name.toLowerCase();
	const table = policy ?? DEFAULT_TOOLS_POLICY;
	if ((table?.overrides ?? {})[name] !== undefined) return false;
	if (Array.isArray(table?.raised) && table.raised.includes(name)) return false;
	if (Array.isArray(table?.denied) && table.denied.includes(name)) return false;
	if (MIXED_TOOLS[lower] !== undefined) return false;
	if (isLocalLedger(lower)) return false;
	return true;
}

/** Does this text name a credential file? Path-shaped only — used by snapshot redaction. */
export function isSecretLike(text) {
	const value = typeof text === 'string' ? text : '';
	if (value === '') return false;
	for (const pattern of SECRET_PATHS) {
		if (pattern.test(value)) return true;
	}
	return false;
}

/**
 * Action-aware tiers.
 *
 * Some tools are a *wrapper* around a dozen verbs: `plugin_manager list_bundles` is a
 * read, `plugin_manager install_bundle` changes the host. Judging the tool alone made
 * every one of them pop a human panel — 10 of the 52 `plugin_manager` rows in the
 * ledger were pure reads.
 *
 * So a tool can be declared `mixed`: its verb decides (action parameter first, tool-name
 * suffix second). The verb tables are deliberately short and closed — an unknown verb
 * falls through to the tool's write tier, and finally to `human`. A wrong guess here
 * means an auto-pass, which costs more than one extra question.
 */
const READ_VERBS = new Set([
	'list', 'get', 'read', 'show', 'status', 'count', 'stat', 'search', 'find', 'query',
	'inspect', 'describe', 'peek', 'expand', 'history',
]);

const WRITE_VERBS = new Set([
	'install', 'remove', 'delete', 'set', 'update', 'write', 'send', 'run', 'exec', 'create',
	'add', 'archive', 'patch', 'replace', 'move', 'copy', 'done', 'complete', 'pause',
	'resume', 'blocked', 'edit', 'clear', 'bump', 'touch',
]);

/**
 * Tools whose risk lives in the action rather than in the tool. `write` is the tier an
 * unrecognised mutating verb falls back to; `actions` names the exceptions that the verb
 * table would judge wrong in either direction.
 *
 * Two of them are security decisions, not conveniences:
 *   - `skill_manage.read`/'list' stay `human`: reading a skill body pulls untrusted text
 *     into the context, which is a prompt-injection surface, not a harmless read.
 *   - `memory.remove` is `human`: deleting a learned rule silently changes what will be
 *     auto-passed later, so it must not ride on a counter.
 */
const MIXED_TOOLS = Object.freeze({
	plugin_manager: { write: 'human' },
	memory: { write: 'memory', actions: { remove: 'human' } },
	dtodo: { write: 'memory' },
	skill_manage: { write: 'human', actions: { read: 'human', list: 'human' } },
	update_goal: { write: 'human' },
});

/** Tools that only write the agent's own bookkeeping: learnable, never dangerous. */
const LOCAL_LEDGER_TOOLS = new Set(['todo_write', 'fact_register']);
const LOCAL_LEDGER_PREFIXES = ['task_board_', 'team_'];

/** The `action` a call carries, lower-cased; '' when it has none or the JSON is cut. */
export function actionOf(argsText) {
	const text = typeof argsText === 'string' ? argsText : '';
	if (text.trim().charAt(0) !== '{') return '';
	try {
		const parsed = JSON.parse(text);
		if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
		return typeof parsed.action === 'string' ? parsed.action.trim().toLowerCase() : '';
	} catch {
		// A truncated argument block is exactly the case that must not be guessed at.
		return '';
	}
}

/** read / write / '' — the verb class of an action or a tool name. */
export function verbClassOf(verb) {
	const value = String(verb || '').toLowerCase();
	if (value === '') return '';
	if (READ_VERBS.has(value)) return 'read';
	if (WRITE_VERBS.has(value)) return 'write';
	// Compound verbs: `list_bundles` → list, `remove_bundle` → remove.
	for (const part of value.split('_')) {
		if (READ_VERBS.has(part)) return 'read';
		if (WRITE_VERBS.has(part)) return 'write';
	}
	return '';
}

function isLocalLedger(lower) {
	if (LOCAL_LEDGER_TOOLS.has(lower)) return true;
	return LOCAL_LEDGER_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

/**
 * The tier a *call* is allowed up to: the tool's explicit tier first (memory is the
 * strongest rule and settings may only raise to `ai`), then the mixed-tool verb, then the
 * local-ledger families, then the policy default.
 */
export function callTierOf(toolName, argsText, policy) {
	const name = String(toolName ?? '');
	const lower = name.toLowerCase();
	const table = policy ?? DEFAULT_TOOLS_POLICY;
	const overrides = table?.overrides ?? {};
	const explicit = overrides[name];
	if (explicit === 'memory') return 'memory';
	const raised = Array.isArray(table?.raised) ? table.raised : [];
	const denied = Array.isArray(table?.denied) ? table.denied : [];
	if (raised.includes(name)) return 'ai';
	if (denied.includes(name)) return 'human';
	const mixed = MIXED_TOOLS[lower];
	if (mixed !== undefined) {
		const action = actionOf(argsText);
		const exceptions = mixed.actions ?? {};
		if (action !== '' && typeof exceptions[action] === 'string') return exceptions[action];
		const verb = action !== '' ? action : lower;
		const kind = verbClassOf(verb);
		if (kind === 'read') return 'ai';
		if (kind === 'write') return mixed.write === 'memory' ? 'memory' : 'human';
		return 'human';
	}
	if (explicit === 'ai') return 'ai';
	if (isLocalLedger(lower)) return 'memory';
	const fallback = table?.default;
	return fallback === 'ai' || fallback === 'memory' ? fallback : 'human';
}

export const DEFAULT_TOOLS_POLICY = Object.freeze({
	default: 'human',
	overrides: Object.freeze({
		ops_bash: 'ai',
		bash: 'ai',
		win_bash: 'ai',
		pwsh: 'ai',
		powerShell: 'ai',
		write: 'memory',
		edit: 'memory',
		str_replace_editor: 'memory',
		run_code: 'memory',
		plugin_manager: 'human',
	}),
});

/**
 * The built-in AI baseline: shell runners plus everything that only reads. Reading is
 * where a rubber stamp costs least and where a human is least able to judge — but the
 * hard-risk classes still win, so a read of a credential file never reaches this path.
 *
 * This list is code, not a setting: the settings page only carries the deltas (extra
 * tools to send to the reviewer, tools to keep away from it).
 */
export const DEFAULT_AI_TOOLS = Object.freeze([
	'ops_bash', 'bash', 'win_bash', 'pwsh', 'powerShell',
	'ops_read_files', 'ops_inspect_local_file', 'ops_grep', 'ops_glob', 'read', 'grep', 'glob',
	'web_fetch', 'read_page', 'web_search', 'x_search',
	'job_output', 'job_list', 'ops_status',
	// Read-only, argument-less listings: the reviewer only ever sees the tool name, so there is
	// no content to leak, and asking a human every time is pure noise. `tool_activate` is NOT
	// here on purpose — it widens what the session may call, which is a decision for a human.
	'list_agents', 'list_subagent_models', 'get_goal',
]);

/**
 * The tool table for one settings snapshot. Three layers, in order:
 *
 *   1. DEFAULT_TOOLS_POLICY   — the per-tool floors (memory tier, plugin_manager, …).
 *   2. DEFAULT_AI_TOOLS       — the built-in AI baseline, hardcoded on purpose.
 *   3. `settings.aiTools`      — extra tools to send to the reviewer.
 *   4. `settings.aiToolsDeny`  — tools to keep away from it; this wins over 2 and 3.
 *
 * A memory-tier tool stays memory at every layer: memory is the *stronger* rule, and a
 * blacklist that demoted it would silently turn "learned" into "always ask".
 */
export function toolsPolicyOf(settings) {
	const overrides = { ...DEFAULT_TOOLS_POLICY.overrides };
	const raise = (list) => {
		for (const tool of Array.isArray(list) ? list : []) {
			if (typeof tool !== 'string' || tool === '') continue;
			if (overrides[tool] === 'memory') continue;
			overrides[tool] = 'ai';
		}
	};
	const lower = (list) => {
		for (const tool of Array.isArray(list) ? list : []) {
			if (typeof tool !== 'string' || tool === '') continue;
			if (overrides[tool] === 'memory') continue;
			overrides[tool] = 'human';
		}
	};
	raise(DEFAULT_AI_TOOLS);
	raise(settings?.aiTools);
	lower(settings?.aiToolsDeny);
	// `raised` / `denied` keep the *intent* of each list: a merged map alone cannot tell
	// "the baseline happens to be ai" from "the human explicitly asked for this tool".
	const raised = [];
	for (const tool of [...DEFAULT_AI_TOOLS, ...(Array.isArray(settings?.aiTools) ? settings.aiTools : [])]) {
		if (typeof tool === 'string' && tool !== '') raised.push(tool);
	}
	const denied = [];
	for (const tool of Array.isArray(settings?.aiToolsDeny) ? settings.aiToolsDeny : []) {
		if (typeof tool === 'string' && tool !== '') denied.push(tool);
	}
	return { default: DEFAULT_TOOLS_POLICY.default, overrides, raised, denied };
}

const TIERS = new Set(['ai', 'memory', 'human']);
const RANK = { ai: 3, memory: 2, human: 1 };

/** The tier a tool is allowed up to, ignoring who asked. */
export function tierOf(toolName, policy) {
	const table = policy ?? DEFAULT_TOOLS_POLICY;
	if (toolName !== '' && typeof table?.overrides?.[toolName] === 'string') {
		const tier = table.overrides[toolName];
		return TIERS.has(tier) ? tier : 'human';
	}
	const fallback = table?.default;
	return TIERS.has(fallback) ? fallback : 'human';
}

/** Stricter of two tiers; used by the per-agent narrowing. */
export function stricterTier(left, right) {
	const a = TIERS.has(left) ? left : 'human';
	const b = TIERS.has(right) ? right : 'human';
	return RANK[a] <= RANK[b] ? a : b;
}

/**
 * One call that answers "may this be auto-decided, and by what".
 * @returns {{tier:'ai'|'memory'|'human', hardRisk?:{rule:string,label:string}, riskLevel:string}}
 */
export function classify(toolName, argsText, options = {}) {
	// A script this call is about to run, already read and scanned by the caller. It arrives as a
	// decision, not as text: `policy.js` stays free of the file system, so `hardRisk()` remains a
	// pure function of its arguments and every test of it stays a test of a pure function.
	const scriptRisk = options.scriptRisk;
	if (scriptRisk !== undefined && scriptRisk !== null) {
		return { tier: 'human', hardRisk: { rule: scriptRisk.rule, label: scriptRisk.label, script: scriptRisk }, riskLevel: 'high' };
	}
	const hit = hardRisk(toolName, argsText, options);
	if (hit !== undefined) {
		// An exempt credential path stops deciding alone: it goes to the reviewer like any other
		// call, but the risk floor stays high so the row still reads as "credentials".
		if (hit.exempt === true) {
			// The exempt hit only changes *who decides*; the risk level is the reviewer's call,
			// and the row carries a `命中豁免` label so nobody has to guess why it got there.
			return { tier: callTierOf(toolName, argsText, options.toolsPolicy), hardRiskExempt: hit, riskLevel: 'unknown' };
		}
		// A relaxed delete still reads as a deletion (risk stays high) and still reaches the
		// reviewer; what it loses is memory and the file switch, so no number of approvals can
		// turn a delete into an auto-pass. Reported, never absorbed (2026-11-26).
		if (typeof hit.relaxed === 'string') {
			return { tier: callTierOf(toolName, argsText, options.toolsPolicy), deleteRelaxed: { ...hit }, riskLevel: 'high' };
		}
		// Hard risk wins outright: no AI, no memory, no counting.
		return { tier: 'human', hardRisk: hit, riskLevel: 'high' };
	}
	// D layer: an unjudged tool whose arguments could execute or send something never
	// reaches memory, the file switch or the reviewer.
	if (isUnjudgedTool(toolName, options.toolsPolicy)) {
		const coarse = coarseKeyOf(argsText);
		if (coarse !== undefined) return { tier: 'human', coarse, riskLevel: 'unknown' };
	}
	// The per-agent ceiling is applied by the caller (agentPolicy.clampByAgent) so
	// this stays a pure function of the tool and its arguments.
	return { tier: callTierOf(toolName, argsText, options.toolsPolicy), riskLevel: 'unknown' };
}

/**
 * Directory names that hold credentials, as a search TARGET rather than a file name.
 *
 * `grep "PRIVATE KEY" --path C:/Users/me` never spells `.ssh`, so the file-name patterns in
 * SECRET_PATHS cannot see it — yet the search reads straight through that directory and its
 * hits land in the conversation. This is the list of places a search must not be pointed at.
 */
const SECRET_DIRS = [
	/^(.*[\\/])?\.ssh([\\/]|$)/i,
	/^(.*[\\/])?\.aws([\\/]|$)/i,
	/^(.*[\\/])?\.gnupg([\\/]|$)/i,
	/^(.*[\\/])?\.config[\\/]gcloud([\\/]|$)/i,
	/^(.*[\\/])?\.kube([\\/]|$)/i,
	/^(.*[\\/])?\.docker([\\/]|$)/i,
	/^(.*[\\/])?\.dsh[\\/]storages([\\/]|$)/i,
	/^(.*[\\/])?channel-pack([\\/]|$)/i,
];


/**
 * Does this path point into a directory that holds credentials?
 *
 * Deliberately checks the path itself rather than the whole argument text: a command that
 * merely mentions `.ssh` in a comment is not a search of it, and a search of `C:/Users/me` is
 * a search of `.ssh` whether or not anyone wrote the word.
 */
export function isSecretDir(text) {
	const value = normalPath(text);
	if (value === '') return false;
	for (const pattern of SECRET_DIRS) {
		if (pattern.test(value)) return true;
	}
	return false;
}

/** Tools whose arguments name a directory that will be read wholesale. */
const SEARCH_TOOLS = new Set(['ops_grep', 'grep', 'ops_glob', 'glob', 'ops_read_files', 'read']);

/**
 * The paths one call will read, taken from the arguments rather than the whole text.
 *
 * Returns the *containing directories* as well: `ops_grep {path: "C:/Users/me"}` reads
 * `C:/Users/me/.ssh/id_rsa`, so the check has to ask where the search starts, not only what it
 * names. Only the tools that take a directory are considered — a `write` is covered by the
 * file-name patterns and must not be widened here.
 */
export function readPathsOf(toolName, argsText) {
	const tool = String(toolName ?? '').toLowerCase();
	if (SEARCH_TOOLS.has(tool) === false) return [];
	const text = typeof argsText === 'string' ? argsText : '';
	if (text.trim().charAt(0) !== '{') return [];
	let parsed;
	try {
		parsed = JSON.parse(text);
	} catch {
		return [];
	}
	if (parsed === null || typeof parsed !== 'object') return [];
	const out = [];
	const push = (value) => {
		if (typeof value !== 'string' || value === '') return;
		if (out.includes(value) === false) out.push(value);
	};
	push(parsed.path);
	push(parsed.file_path);
	if (Array.isArray(parsed.pattern)) for (const item of parsed.pattern) push(item);
	if (Array.isArray(parsed.files)) for (const item of parsed.files) push(item?.path);
	return out;
}

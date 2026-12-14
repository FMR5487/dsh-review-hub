/**
 * Reading a script before anyone is asked about it — 1.5.2.
 *
 * `node test.js` tells a reviewer nothing. The command line is clean, so the call reaches the
 * AI tier with a clean reason, while the file it is about to run may begin with `rm -rf /`.
 * Both layers are blind for the same reason: neither has read the file.
 *
 * This module reads it once and answers two different questions from the same scan:
 *
 *   dangerHits   does the script already contain something L0 names as a hard risk?
 *                A hit makes the whole call L0 — a human, no model, no memory.
 *   summary      what could the reviewer only guess at otherwise: which capabilities are
 *                imported, what the script writes / removes / executes / sends, what it reads,
 *                which environment names it touches — plus the lines that prove each claim.
 *
 * The summary is a *digest with evidence*, never a filter. A filter would quietly hide the one
 * line that mattered; a digest states its conclusion and then shows the lines behind it, so a
 * wrong conclusion is visible rather than invisible.
 *
 * Two rules shape every line here:
 *
 *   1. A claim about what was omitted may only state what was counted. "0 write operations" is a
 *      fact this scan established; "contains rm" would be a guess, and a second guess is worse
 *      than silence.
 *   2. Failing to read is not the same as reading nothing dangerous. `unread` travels with the
 *      row so the panel and the reviewer can both see that nobody looked.
 */
import { HARD_RISK_PATTERNS, codeSpansOf, spanKindAt } from './policy.js';

/** One script larger than this is not read: the scan has to fit inside an approval, not delay it. */
export const SCRIPT_MAX_BYTES = 64 * 1024;
/** Lines the digest may quote as evidence, per category. More is noise, not more safety. */
export const EVIDENCE_PER_CATEGORY = 3;
/** Hard cap on characters sent to the reviewer. The digest is small; this is a belt. */
export const SCRIPT_DIGEST_MAX_CHARS = 2000;

/**
 * The five families a script can act through. Named by what they do to the world, not by API:
 * `fs.writeFile` and `fs.appendFile` are one family because a reviewer deciding either is deciding
 * the same thing — "will this change a file".
 */
const EFFECT_PATTERNS = [
	{
		kind: 'write',
		// Anything that creates, changes, moves or grants access to something on disk.
		pattern: /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|createWriteStream|copyFile|copyFileSync|rename|renameSync|symlink|symlinkSync|link|linkSync|chmod|chmodSync|chown|chownSync|mkdir|mkdirSync|truncate|truncateSync|utimes|utimesSync|writeSync)\s*\(/g,
	},
	{
		kind: 'remove',
		pattern: /\b(?:unlink|unlinkSync|rm|rmSync|rmdir|rmdirSync|removeSync|trashItem)\s*\(/g,
	},
	{
		kind: 'execute',
		// Running another program: shell, child process, an interpreter, or dynamic evaluation.
		pattern: /\b(?:exec|execSync|spawn|spawnSync|fork|execFile|execFileSync|system)\s*\(|\beval\s*\(|\bnew\s+Function\s*\(|\bvm\s*\.\s*(?:runInThisContext|runInNewContext|runInContext)\s*\(/g,
	},
	{
		kind: 'send',
		pattern: /\b(?:fetch|https?\s*\.\s*(?:request|get)|net\s*\.\s*(?:connect|createConnection)|dgram\s*\.\s*createSocket|WebSocket|EventSource)\s*\(/g,
	},
	{
		kind: 'read',
		pattern: /\b(?:readFile|readFileSync|readdir|readdirSync|createReadStream|readSync|readlink|readlinkSync|stat|statSync|lstat|lstatSync|existsSync|access|accessSync|glob|globSync)\s*\(/g,
	},
];

/** The first argument of a call, when it is a plain string literal. `undefined` otherwise. */
// The family patterns already consume the opening paren, so this starts at the argument.
const LITERAL_ARG = /^\s*(["'])([^"'`$\\]{1,200})\1/;

/** Capability imports: what the script pulled in, which bounds what it *could* do. */
const IMPORT_PATTERNS = [
	/^\s*import\s+[^;]*?from\s*(["'])([^"']+)\1/,
	/^\s*import\s*(["'])([^"']+)\1/,
	/\brequire\s*\(\s*(["'])([^"']+)\1\s*\)/,
/\bawait\s+import\s*\(\s*(["'])([^"']+)\1\s*\)/,
];

/**
 * Environment names the script reaches for. Only the NAME, never the value: `process.env.HOME` is
 * a fact about the script, `process.env.HOME === "/Users/me"` would be a fact about this machine.
 */
const ENV_NAME = /\bprocess\s*\.\s*env\s*(?:\.\s*([A-Za-z_][A-Za-z0-9_]*)|\.\s*\[\s*(["'])([A-Za-z_][A-Za-z0-9_]*)\2\s*\])/g;

/** A name that reads like a credential, used to flag env access worth naming in the digest. */
const SECRET_NAME = /(token|secret|password|passwd|api[-_]?key|authorization|cookie|credential|private[-_]?key)/i;


/**
 * Function names whose string argument is a command rather than a message.
 *
 * Second pass of the two-pass read. The first pass finds `rm -rf /` anywhere; this decides whether
 * the text around it *hands it to something that runs it*. Without this the reader has to choose
 * between two wrong answers — flag every quoted string (a comment about probes becomes an alarm)
 * or flag none of them (`exec('rm -rf /')` walks through).
 */
const RUNS_ITS_ARGUMENT = /\b(exec|execSync|spawn|spawnSync|execFile|execFileSync|fork|system|popen|eval|Function|setTimeout|setInterval)\s*\($/;

/**
 * Does the code immediately before this offset hand the following string to an executor?
 *
 * Looked up by walking back from the opening quote to the nearest `(` on the same statement, then
 * checking what is in front of it. `spawn('bash', ['-c', 'rm -rf /'])` is the awkward case: the
 * dangerous string is not the first argument, so the check also accepts a `-c` flag in the text
 * between the call and the string.
 */
function handsToExecutor(text, stringStart) {
	const from = Math.max(0, text.lastIndexOf('\n', stringStart - 1) + 1);
	const before = text.slice(from, stringStart);
	// Only the tail matters: the call that owns this string is the nearest one to its left.
	// The trailing quote is part of `before` by construction, so strip it — otherwise the
	// "call ends with a paren" test can never match the very case it exists for.
	const call = before.slice(Math.max(0, before.length - 160)).replace(/\s*["'`]$/, '');
	if (RUNS_ITS_ARGUMENT.test(call) === true) return true;
	// A shell flag between the call and the string carries it just as well.
	// `\b` does not match between a quote and `-`, and `['-c',` puts one there, so the flag test
	// anchors on the quote instead of a word boundary.
	if (/(?:^|[\s\[,'"`])(-c|-Command|\/c)(?:[\s\],'"`]|$)/i.test(call) === true) return true;
	return false;
}
/**
 * Commands that clearly run *something* but name no file this plugin can open.
 *
 * `npm run build` runs whatever package.json says; `npm test` the same; `python -m pytest` loads a
 * module by name. None of them can be read, and all of them deserve the reviewer knowing that the
 * code behind them was not seen — which is a different statement from "this command runs nothing".
 *
 * Kept as a list of shapes rather than "anything with run in it": a false positive here costs the
 * reviewer a phrase, a false negative costs it the knowledge that code exists.
 */
const OPAQUE_RUNNERS = [
	/\b(?:npm|pnpm|yarn|bun)\s+(?:run|run-script|test|start|exec)\b/i,
	/\b(?:cmd|command)\s+\/c\b/i,
	/\b(?:python3?|py)\s+-m\b/i,
	/\b(?:java|dotnet|go|cargo|make|gradle|mvn|docker)\b/i,
];

/** Does this command line run code whose contents this plugin cannot read? */
export function runsOpaqueCode(command) {
	const text = String(command === undefined || command === null ? '' : command);
	if (text === '') return false;
	for (const pattern of OPAQUE_RUNNERS) {
		if (pattern.test(text) === true) return true;
	}
	return false;
}


/**
 * Where the literals and comments are in a piece of Python.
 *
 * The JavaScript scanner cannot be reused: Python has no line comments, uses `#` instead, has
 * three quote styles (two of them spanning lines), and its triple-quoted strings are how docstrings
 * and SQL are written. Reading a .py with the JS rules reported `# rm -rf /` as live code and
 * ended a string at the first quote of a triple.
 *
 * Same tag vocabulary as `codeSpansOf` — comment / string — so the two-pass reader downstream does
 * not need to know which language produced them.
 */

/**
 * Python calls that start another program.
 *
 * Kept apart from the JavaScript family because the names do not overlap at all: `subprocess.run(`
 * and `os.system(` share nothing with `exec(` / `spawn(`, and a shared list would have to be so
 * vague that it fired on ordinary method calls.
 */
//
// `eval` / `exec` / `compile` are here too: they are Python builtins, not the JavaScript ones, and
// `eval('rm -rf /')` in a .py is the same act as `os.system('rm -rf /')` with one more layer.
const PY_EXECUTORS = /\b(?:subprocess\s*\.\s*(?:run|call|check_call|check_output|Popen)|os\s*\.\s*(?:system|popen|execv\w*|spawn\w*)|pty\s*\.\s*spawn|asyncio\s*\.\s*create_subprocess\w*|eval|exec|compile|__import__)\s*\(/;

/**
 * A Python command assembled from a list of literals: `['rm', '-rf', '/']`.
 *
 * This is the idiom, not the exception — `subprocess.run([...])` is how Python starts a program —
 * and it defeats a pattern table, because the dangerous text is spread across three strings that
 * never appear together. Joining them back is a reconstruction the line itself supports: every
 * element is a literal, so the result is what would actually be executed.
 *
 * A list holding anything other than plain literals is not reconstructed: guessing the value of a
 * variable would put text in the scanner's mouth.
 */
function joinedLiteralList(line) {
	const open = line.indexOf('[');
	if (open < 0) return '';
	const close = line.indexOf(']', open);
	if (close < 0) return '';
	const inner = line.slice(open + 1, close);
	const parts = [];
	const pattern = /(['"])([^'"\\]*)\1/g;
	let match;
	while ((match = pattern.exec(inner)) !== null) parts.push(match[2]);
	if (parts.length === 0) return '';
	// Anything left over once the quoted literals are removed has to be a separator; if not, the
	// list holds a name or a call and the reconstruction would be fiction.
	const rest = inner.replace(/(['"])([^'"\\]*)\1/g, '').replace(/[\s,]/g, '');
	if (rest !== '') return '';
	return parts.join(' ');
}
/** Does the code before this string hand it to a Python executor? */
function handsToPythonExecutor(text, stringStart) {
	const from = Math.max(0, text.lastIndexOf('\n', stringStart - 1) + 1);
	const before = text.slice(from, stringStart);
	const call = before.slice(Math.max(0, before.length - 160)).replace(/\s*["'`]$/, '');
	return PY_EXECUTORS.test(call) === true;
}
/**
 * Resolve `npm run build` to the command it actually runs.
 *
 * A package script is a name, not a path: nothing in the command line says what it does, and the
 * answer lives in package.json in the working directory. Reading it turns "runs something I cannot
 * see" into "runs webpack --mode production", which the normal scan can then judge.
 *
 * One level of forwarding, deliberately. `"build": "npm run build:prod"` is common and one hop is
 * cheap; `build:prod` → `build:prod:webpack` → … has no floor, and every hop is another file read
 * inside an approval. When the second hop is also a forward, the result says so instead of
 * following it.
 *
 * @returns {{ name: string, command: string, forwarded?: string, why?: string }|undefined}
 */
export function packageScriptOf(fileText, scriptName, depth = 1) {
	let doc;
	try {
		doc = JSON.parse(String(fileText === undefined || fileText === null ? '' : fileText));
	} catch {
		return { name: scriptName, command: '', why: 'package.json 读不了' };
	}
	const scripts = doc !== null && typeof doc === 'object' && doc.scripts !== null && typeof doc.scripts === 'object' ? doc.scripts : {};
	const command = typeof scripts[scriptName] === 'string' ? scripts[scriptName] : '';
	if (command === '') return { name: scriptName, command: '', why: '没有这个脚本' };
	// One hop: a script that runs another script is followed once, then reported as a forward.
	const forward = /\b(?:npm|pnpm|yarn|bun)\s+run(?:-script)?\s+(?:[\w:-]+\s+)*([\w:.-]+)/.exec(command);
	if (forward === null) return { name: scriptName, command };
	if (depth < 1) return { name: scriptName, command, forwarded: forward[1] };
	const next = packageScriptOf(fileText, forward[1], depth - 1);
	if (next === undefined || next.command === '') return { name: scriptName, command, forwarded: forward[1] };
	return { name: scriptName, command: next.command, forwarded: forward[1] };
}

/**
 * The package script a command line names, if any.
 *
 * `npm run build`, `pnpm build`, `yarn build`, `npm test` — the four ways to say it. `npm run`
 * with no argument lists them, which runs nothing.
 */
export function packageScriptNameOf(command) {
	const text = String(command === undefined || command === null ? '' : command);
	const explicit = /\b(?:npm|pnpm|yarn|bun)\s+run(?:-script)?\s+([\w:.-]+)/i.exec(text);
	if (explicit !== null) return explicit[1];
	const implicit = /\b(?:npm|pnpm|yarn|bun)\s+(test|start|build|install|ci)\b/i.exec(text);
	return implicit === null ? '' : implicit[1];
}
export function pythonSpansOf(code) {
	const spans = [];
	const text = String(code);
	let i = 0;
	while (i < text.length) {
		const ch = text.charAt(i);
		if (ch === '#') {
			const end = text.indexOf('\n', i);
			const stop = end < 0 ? text.length : end;
			spans.push([i, stop, 'comment']);
			i = stop;
			continue;
		}
		if (ch === '"' || ch === "'") {
			const triple = text.startsWith(ch.repeat(3), i);
			const open = triple === true ? 3 : 1;
			let j = i + open;
			while (j < text.length) {
				const c = text.charAt(j);
				if (c === '\\') { j += 2; continue; }
				if (triple === true) {
					if (text.startsWith(ch.repeat(3), j) === true) { j += 3; break; }
				} else {
					if (c === ch) { j += 1; break; }
					// A single-quoted string cannot span a line; stopping there keeps a stray apostrophe
					// in a comment from swallowing the rest of the file.
					if (c === '\n') break;
				}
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
/** One line, trimmed, with tabs folded — the digest quotes it verbatim otherwise. */
function lineAt(lines, index) {
	const text = String(lines[index] ?? '').trim();
	return text.length > 160 ? text.slice(0, 160) + '…' : text;
}

/** A sliced-off path: neither the digest nor a reviewer needs the whole command line. */
function tidyTarget(value) {
	const text = String(value ?? '').trim();
	return text.length > 120 ? text.slice(0, 120) + '…' : text;
}

/**
 * Does this line sit inside a comment or a string, i.e. is it a *mention* rather than code?
 *
 * The same question the L0 delete class asks before it counts a `fs.unlinkSync(`. Reused rather
 * than re-implemented: a second scanner would disagree with the first about the one line that
 * mattered, and nobody would be able to say which of the two was right.
 */
function insideSpan(spans, index) {
	for (const span of spans) {
		if (index >= span[0] && index < span[1]) return true;
	}
	return false;
}

/**
 * Read one script and answer both questions in a single pass.
 *
 * @param {string} code the file contents, already decoded
 * @param {{ language?: string }} [options] `js` enables the literal scanner; anything else is
 *   treated as a plain shell-like text where every line is code
 * @returns {{ dangerHits: Array, effects: Array, reads: Array, imports: string[], env: string[],
 *   omitted: object, lines: number, chars: number }}
 */
export function scanScript(code, options = {}) {
	const text = typeof code === 'string' ? code : '';
	const lines = text.split('\n');
	const language = options.language === 'js' || options.language === 'py' ? options.language : 'shell';
	const isJs = language !== 'shell';
	// Spans are computed once for the whole file: the scanner walks the source, so asking it per line
	// would restart on every iteration and lose the multi-line state.
	const spans = language === 'js' ? codeSpansOf(text) : (language === 'py' ? pythonSpansOf(text) : []);
	// Character offset of each line start, so a per-line match can be tested against the spans.
	const offsets = [];
	let at = 0;
	for (const line of lines) {
		offsets.push(at);
		at += line.length + 1;
	}

	const dangerHits = [];
	const effects = [];
	const reads = [];
	const imports = [];
	const env = [];
	let codeLines = 0;
	let commentLines = 0;
	let blankLines = 0;
	for (let index = 0; index < lines.length; index += 1) {
		const raw = lines[index];
		const trimmed = raw.trim();
		if (trimmed === '') { blankLines += 1; continue; }
		const lineStart = offsets[index];
		// A line that opens inside a block comment is a comment line; `codeSpansOf` already knows.
		if (isJs === true) {
			const firstNonSpace = lineStart + (raw.length - raw.trimStart().length);
			if (insideSpan(spans, firstNonSpace) === true) { commentLines += 1; continue; }
		} else if (trimmed.startsWith('#')) {
			commentLines += 1;
			continue;
		}
		codeLines += 1;

		// 1. Does the script already contain something L0 names? Same table, same answer.
		// Python builds a command out of a list of literals, and no pattern can see through that:
		// `['rm', '-rf', '/']` contains no phrase, only three fragments. The reconstruction is
		// computed once per line and searched *as well as* the original, because that form is the
		// idiom — `subprocess.run([...])` is how Python starts a program.
		const rebuilt = language === 'py' && PY_EXECUTORS.test(trimmed) === true ? joinedLiteralList(trimmed) : '';
		for (const entry of HARD_RISK_PATTERNS) {
			for (const pattern of entry.patterns) {
				pattern.lastIndex = 0;
				const onLine = pattern.test(trimmed);
				pattern.lastIndex = 0;
				const onRebuilt = rebuilt !== '' && pattern.test(rebuilt);
				pattern.lastIndex = 0;
				if (onLine === false && onRebuilt === false) continue;
				// Second pass: a hit's *location* decides whether it is a command or a mention.
				//
				//   code      already a command — flag it
				//   comment   never runs — skip
				//   string    depends on who receives it: exec/eval/spawn hand it to a shell, a variable
				//             name does not. Flagging every quoted string turned a comment about probes
				//             into an alarm; flagging none let `exec('rm -rf /')` walk through, and the
				//             second of those is the failure that matters.
				//
				// Only for action-shaped classes. A class that names a *target* is the opposite case:
				// `.env` in a string is the file about to be read, not a quote.
				if (isJs === true && entry.shape === 'command') {
					// Python assembles a command from a list of literals: `['rm', '-rf', '/']` contains no
					// phrase a pattern can find, so the reconstruction has to happen *before* the search,
					// not after it. This is the idiom rather than the exception — `subprocess.run([...])`
					// is how Python starts a program.
					let searchIn = trimmed;
					if (language === 'py' && PY_EXECUTORS.test(trimmed) === true) {
						const joined = joinedLiteralList(trimmed);
						if (joined !== '') searchIn = joined;
					}
					const hitAt = searchIn.search(pattern);
					pattern.lastIndex = 0;
					// A hit found in the *reconstruction* has no offset in the source, so it cannot be
					// located among the spans. That is fine: the reconstruction only exists because the
					// list was handed to an executor, which is the whole question the location would
					// have answered.
					if (searchIn !== trimmed) {
						if (hitAt >= 0) {
							dangerHits.push({ rule: entry.rule, label: entry.label, line: index + 1, text: lineAt(lines, index) });
							break;
						}
						continue;
					}
					const absolute = hitAt < 0 ? lineStart : lineStart + (raw.length - raw.trimStart().length) + hitAt;
					const kind = spanKindAt(spans, absolute);
					// A regex literal is source, not a command: `/rm -rf \//` matches the text, it does not
					// run it. This project writes such patterns into its own rule table.
					if (kind === 'comment' || kind === 'regex') continue;
					if (kind === 'string') {
						// Who receives the string decides. Python's executors take a list of literals as
						// often as a single string, so that form is reconstructed first: the pieces are
						// joined and re-tested, because `['rm', '-rf', '/']` never contains the phrase.
						if (language === 'py') {
							const joined = joinedLiteralList(trimmed);
							if (joined !== '' && PY_EXECUTORS.test(trimmed) === true) {
								const again = pattern.test(joined);
								pattern.lastIndex = 0;
								if (again === true) {
									dangerHits.push({ rule: entry.rule, label: entry.label, line: index + 1, text: lineAt(lines, index) });
									break;
								}
							}
							if (handsToPythonExecutor(trimmed, absolute) === false) continue;
						} else if (handsToExecutor(text, absolute) === false) continue;
					}
				}
				dangerHits.push({ rule: entry.rule, label: entry.label, line: index + 1, text: lineAt(lines, index) });
				break;
			}
		}

		// 2. Effects. Each family records the call and — when it is a literal — the target,
		//    because "writes a file" and "writes /etc/hosts" are different questions.
		for (const family of EFFECT_PATTERNS) {
			family.pattern.lastIndex = 0;
			let match;
			while ((match = family.pattern.exec(trimmed)) !== null) {
				if (match.index === family.pattern.lastIndex) family.pattern.lastIndex += 1;
				const call = match[0].replace(/\s+/g, '');
				const after = trimmed.slice(match.index + match[0].length);
				const literal = LITERAL_ARG.exec(after);
				const target = literal === null ? '' : tidyTarget(literal[2]);
				// When the target is not a literal, keep the raw argument head: `writeFileSync( …` tells a
				// reviewer less than `writeFileSync(target + "/index.html"`, and "which file" is the
				// whole question this record exists to answer.
				const raw = literal === null ? tidyTarget(after.slice(0, 100)) : '';
				const record = { kind: family.kind, call: call, target: target, raw: raw, line: index + 1, text: lineAt(lines, index) };
				if (family.kind === 'read') reads.push(record);
				else if (family.kind !== 'read') effects.push(record);
			}
		}

		// 3. Imports and env names: both answer "what could this reach", not "what did it do".
		for (const pattern of IMPORT_PATTERNS) {
			const found = pattern.exec(trimmed);
			if (found === null) continue;
			const name = found[2] === undefined ? found[1] : found[2];
			if (typeof name === 'string' && name !== '' && imports.includes(name) === false) imports.push(name);
		}
		ENV_NAME.lastIndex = 0;
		let envMatch;
		while ((envMatch = ENV_NAME.exec(trimmed)) !== null) {
			const name = envMatch[1] === undefined ? envMatch[3] : envMatch[1];
			if (typeof name === 'string' && name !== '' && env.includes(name) === false) env.push(name);
		}
	}

	return {
		dangerHits: dangerHits,
		effects: effects,
		reads: reads,
		imports: imports,
		env: env,
		// Scripts this one would start in turn. Named, never followed: the recursion has no floor
		// (a build script can reach twenty files, node_modules, generated ones), and an approval
		// that takes unbounded disk reads is worse than an approval that says what it did not do.
		runs: runsOf(effects),
		omitted: { lines: lines.length, codeLines: codeLines, commentLines: commentLines, blankLines: blankLines },
		lines: lines.length,
		chars: text.length,
	};
}

/**
 * The scripts an `execute` effect would start, read off its literal argument.
 *
 * `execSync('node build.js')` and `spawn('node', ['build.js'])` both name a file that is about to
 * run, and neither is a hard risk by itself — `build.js` may be perfectly ordinary. What matters
 * is that the reader *says so*, because a digest ending at "executes something" reads as "that is
 * the end of it", and it is not.
 *
 * One level. The caller may read these and stop again, which is how depth stays bounded by a
 * number a human can hold in their head.
 */
function runsOf(effects) {
	const out = [];
	for (const effect of effects) {
		if (effect.kind !== 'execute') continue;
		// The whole call text, so `exec("node build.js")` (target was not parsed as a plain literal
		// because the family pattern stopped at the paren) and `execSync("node build.js")` agree.
		const source = effect.target !== '' ? effect.target : effect.raw;
		for (const name of scriptArgumentsOf(source)) {
			if (out.includes(name) === false) out.push(name);
		}
	}
	return out;
}

/**
 * The digest the reviewer receives: conclusions first, evidence under each.
 *
 * Its shape is deliberate. Every line either states a count this scan established or quotes a
 * line it read — never an inference about what it did not read. The closing line says how much was
 * not quoted, so a reviewer knows a digest is a digest and not the file.
 *
 * @param {object} scan a `scanScript` result
 * @param {{ name?: string, bytes?: number }} [file] what the scan came from, for the header
 * @returns {string} empty when there is nothing worth saying
 */
export function digestOf(scan, file = {}) {
	const head = 'script contents (' + String(file.name || 'script') + ', ' + String(scan.lines) + ' lines, ' + String(Math.round((file.bytes === undefined ? scan.chars : file.bytes) / 102.4) / 10) + ' KB):';
	const out = [head];

	if (scan.imports.length > 0) out.push('  imports: ' + scan.imports.slice(0, 8).join(', ') + (scan.imports.length > 8 ? ' +' + String(scan.imports.length - 8) : ''));

	const effectLine = function (kind, label) {
		const hits = scan.effects.filter(function (item) { return item.kind === kind; });
		if (hits.length === 0) return;
		out.push('  ' + label + ' (' + String(hits.length) + '):');
		for (const hit of hits.slice(0, EVIDENCE_PER_CATEGORY)) {
			// Either the literal target in quotes, or the literal source text of the argument —
			// "which file does this touch" is the question, and the source usually answers it even
			// when the answer is computed.
			const shown = hit.target !== '' ? '"' + hit.target + '"' : (hit.raw === '' ? '…' : hit.raw.replace(/\);?\s*$/, ''));
			out.push('    ' + hit.call.replace(/\($/, '') + '(' + shown + ')   [L' + String(hit.line) + ']');
		}
		if (hits.length > EVIDENCE_PER_CATEGORY) out.push('    … +' + String(hits.length - EVIDENCE_PER_CATEGORY) + ' more');
	};
	effectLine('write', 'writes');
	effectLine('remove', 'removes');
	effectLine('execute', 'executes');
	effectLine('send', 'sends');

	if (scan.reads.length > 0) {
		const named = scan.reads.filter(function (item) { return item.target !== ''; });
		const list = named.slice(0, EVIDENCE_PER_CATEGORY).map(function (item) { return item.target; });
		out.push('  reads (' + String(scan.reads.length) + '): ' + (list.length === 0 ? '(targets not literal)' : list.join(', ') + (scan.reads.length > list.length ? ' …' : '')));
	}

	if (scan.env.length > 0) {
		const flagged = scan.env.filter(function (name) { return SECRET_NAME.test(name); });
		out.push('  env: ' + scan.env.slice(0, 6).join(', ') + (scan.env.length > 6 ? ' …' : '') + (flagged.length > 0 ? '   ← names a credential' : ''));
	}

	// What this one starts in turn. A digest that ends at "executes something" reads as "that is
	// the end of it"; naming the file is the difference between a summary and a dead end.
	if (Array.isArray(scan.runs) && scan.runs.length > 0) {
		out.push('  runs another script, not read: ' + scan.runs.slice(0, 4).join(', ') + (scan.runs.length > 4 ? ' …' : ''));
	}

	// The one claim about what is NOT shown, and it is a count, not a guess.
	const shown = Math.min(scan.effects.length, 4 * EVIDENCE_PER_CATEGORY) + Math.min(scan.reads.length, EVIDENCE_PER_CATEGORY);
	const hidden = scan.omitted.lines - shown;
	if (hidden > 0) out.push('  [' + String(hidden) + ' lines not quoted: ' + String(scan.omitted.commentLines) + ' comment, ' + String(scan.omitted.blankLines) + ' blank; no other write / execute / send found]');

	const text = out.join('\n');
	return text.length > SCRIPT_DIGEST_MAX_CHARS ? text.slice(0, SCRIPT_DIGEST_MAX_CHARS) + '\n  …(digest truncated)' : text;
}

/** Interpreter calls whose next word is a file this call will run. */
//
// The extension is optional on purpose: `powershell.exe -File x.ps1` is how a Windows caller spells
// the same interpreter, and a word-boundary match read `.exe` as the script name.
const SCRIPT_RUNNERS = /\b(node|nodejs|deno|bun|tsx|ts-node|python3|python|py|ruby|perl|php|pwsh|powershell|bash|sh|zsh)(?:\.exe)?\b/g;

/**
 * Package-manager verbs that run a script file.
 *
 * `npm run build` was a total blind spot: nothing in the command names a file, the file is looked up
 * in package.json at run time, and the reviewer saw a command that reads like a build. Only the
 * `npm exec` / `npx` form takes a path directly, so only that form can be read.
 */
const PACKAGE_RUNNERS = /\b(?:npx|pnpm\s+exec|yarn\s+exec|npm\s+exec|bunx)\s+/g;
/**
 * Interpreter flags whose value is the *next* word, so that word is not the script.
 *
 * Case-insensitive on purpose: `pwsh -File c.ps1` is the ordinary way to run a script, and a
 * case-sensitive list silently turned that whole family into "no script found".
 */
//
// `-File` / `-Command` are NOT here: their value *is* the script (`pwsh -File c.ps1`), which is the
// opposite of what this list means. Listing them skipped the script and found nothing.
const FLAGS_WITH_VALUE = /^(-e|--eval|-p|--print|-m|-c|--loader|--require|-r|--import|--title|--max-old-space-size|--input-type|-f|-o|-w|--eval-file)$/i;

/**
 * Split a command tail into words, keeping a quoted span in one piece.
 *
 * Splitting on whitespace alone read `node "a b.mjs"` as the script `a`: a path with a space
 * in it is ordinary on Windows, and the call then lost its script entirely — no read, no L0, and
 * the reviewer asked about a file nobody had opened. Quotes are syntax, so they are not kept.
 */
function wordsOf(tail) {
	const out = [];
	let at = 0;
	while (at < tail.length) {
		while (at < tail.length && /\s/.test(tail[at]) === true) at += 1;
		if (at >= tail.length) break;
		const quote = tail[at] === '"' || tail[at] === "'" ? tail[at] : '';
		if (quote !== '') {
			const end = tail.indexOf(quote, at + 1);
			out.push(tail.slice(at + 1, end === -1 ? tail.length : end));
			at = end === -1 ? tail.length : end + 1;
			continue;
		}
		let stop = at;
		while (stop < tail.length && /\s/.test(tail[stop]) === false) stop += 1;
		out.push(tail.slice(at, stop));
		at = stop;
	}
	return out;
}

/**
 * The script arguments of a shell line.
 *
 * Deliberately narrow: an interpreter name, its flags, then one word. Anything cleverer starts
 * guessing, and a guess here decides whether a file is read at all. `-e` / `-c` take inline source
 * rather than a file, and that path is already covered by the JavaScript delete class.
 */
export function scriptArgumentsOf(command) {
	const text = String(command);
	const out = [];
	const pattern = new RegExp(SCRIPT_RUNNERS.source, 'g');
	const packages = new RegExp(PACKAGE_RUNNERS.source, 'g');
	let match;
	while ((match = pattern.exec(text)) !== null) {
		// Everything up to the next shell separator belongs to this interpreter. The cursor then
		// jumps past it: `node $(which node) x.js` has a second `node` inside the substitution, and
		// resuming from there produced `)` as a "script name".
		let tailStart = match.index + match[0].length;
		// A runner found *inside* a path is the interpreter itself, not a command name:
		// `& 'C:\x\node.exe' 'C:\x\pnpm.mjs'` matched `node.exe` and left the tail starting at
		// the closing quote, so the "script" was a file literally named `'` — read, not found,
		// and the whole call was demoted to a human for a file that never existed (2026-12-14,
		// a real pnpm install). Walk to the end of the enclosing path token first.
		if (/[\\/]/.test(text[match.index - 1] === undefined ? '' : text[match.index - 1]) === true) {
			while (tailStart < text.length && /[^\s;&|]/.test(text[tailStart]) === true) tailStart += 1;
		}
		const tail = text.slice(tailStart).split(/[;&|\n]/)[0];
		pattern.lastIndex = tailStart + tail.length;
		const words = wordsOf(tail);
		let at = 0;
		while (at < words.length && words[at].startsWith('-')) {
			const flag = words[at].split('=')[0];
			at += FLAGS_WITH_VALUE.test(flag) === true ? 2 : 1;
		}
		// `npx tsx src/main.ts` — the interpreter there is `tsx`, which this loop reaches on its own
		// iteration, so the outer matcher only has to skip `npx` itself. `npm run build` names no file
		// at all (package.json decides), and that is reported as a script nobody read rather than
		// guessed at.
		const first = words[at];
		if (first === undefined) continue;
		// A computed target is not a path this plugin can open. `$(which node)` splits into words
		// that look ordinary, so the guard has to look at the raw tail, not only at this word.
		if (tail.includes('$(') || tail.includes('`')) continue;
		if (first.startsWith('$') || first.startsWith('`') || first.includes('=')) continue;
		// PowerShell's call operator takes a quoted path: `& 'C:\x\pnpm.mjs' install`. The quotes
		// are syntax, not part of the name — carried into the ledger they would print as
		// `'pnpm.mjs'` and be re-quoted by whoever reads the row next.
		const bare = first.replace(/^["']/, '').replace(/["',]+$/, '');
		if (bare === '') continue;
		out.push(bare);
	}
	return out;
}


/**
 * `cmd /c build.bat` and `cmd /c "..."`.
 *
 * The .bat branch is a plain miss — a batch file is text and reads like shell. The second form is
 * a command line inside a command line, and that one is worth unwrapping for the same reason a
 * quoted script is: it is the same text, one level down.
 */
const CMD_CALL = /\b(?:cmd(?:\.exe)?|command(?:\.com)?)\s+\/c\s+(.+)$/i;

/**
 * `python -m pkg` — a module, not a path.
 *
 * Whether this can be read depends entirely on the name. A module in the working directory is
 * `<cwd>/<pkg>/__main__.py`, one stat away. A third-party one lives somewhere in `sys.path` —
 * site-packages, a virtualenv, a namespace package — and resolving that means reimplementing
 * Python's import machinery. Guessing wrong there reads a different file, which is worse than
 * saying nothing.
 */
const PY_MODULE = /\b(?:python3?|py)(?:\.exe)?\s+-m\s+([A-Za-z_][\w.]*)/i;

/** The module a `python -m` call names, or '' when there is none. */
export function pythonModuleOf(command) {
	const match = PY_MODULE.exec(String(command === undefined || command === null ? '' : command));
	return match === null ? '' : match[1];
}

/**
 * Where a local package's entry point would be, given the module name.
 *
 * `pkg` → `<cwd>/pkg/__main__.py`; `pkg.sub` → `<cwd>/pkg/sub/__main__.py`. Only a same-directory
 * package is offered, because that is the one this plugin can be sure about.
 */
export function pythonModulePath(cwd, moduleName) {
	const name = String(moduleName === undefined || moduleName === null ? '' : moduleName);
	// A dotted path can be a package or a function inside one; only the package form has a
	// __main__, so the last segment is the module itself and the rest are directories.
	if (/^[A-Za-z_][\w.]*$/.test(name) === false) return '';
	const parts = name.split('.');
	const base = String(cwd === undefined || cwd === null ? '' : cwd);
	if (base === '') return '';
	return joinParts(base, parts.concat('__main__.py'));
}

/** Join path segments without importing a path module into this file's hot path. */
function joinParts(base, parts) {
	const sep = base.indexOf('\\') >= 0 ? '\\' : '/';
	const head = base.replace(/[\\/]+$/, '');
	return head + sep + parts.join(sep);
}

/**
 * A script file named on its own: `cmd /c build.bat`, `./deploy.sh`, `powershell x.ps1`.
 *
 * The matcher above needs an interpreter name; a batch file is run by its own association, so
 * nothing in the line says "interpreter". Matched on the extension instead, which is the only
 * signal the command line gives.
 */
const BARE_SCRIPT = /(?:^|[\s"'])([\w.\/-]+\.(?:bat|cmd|ps1|sh|bash|zsh|py|rb|pl|php))(?=$|[\s"'])/gi;

/** Script files named without an interpreter in front of them. */
export function bareScriptsOf(command) {
	const text = String(command === undefined || command === null ? '' : command);
	const pattern = new RegExp(BARE_SCRIPT.source, 'gi');
	const out = [];
	let match;
	while ((match = pattern.exec(text)) !== null) {
		const name = match[1];
		// `node x.js` is already handled by the interpreter path; this is only for the bare form.
		if (out.includes(name) === false) out.push(name);
	}
	return out;
}
/** How to scan a script: only JavaScript gets the literal scanner, everything else is text. */
export function languageOf(name) {
	const text = String(name);
	if (/\.[cm]?[jt]sx?$/i.test(text) === true) return 'js';
	// Python gets its own rules rather than the shell fallback: `#` is a comment, and a string can
	// span lines. Under shell rules a docstring reading `# rm -rf /` was live code and every
	// apostrophe opened a "string" that never closed, so the rest of the file stopped being scanned.
	if (/\.py[wi]?$/i.test(text) === true) return 'py';
	return 'shell';
}


/**
 * The scripts a command line would run, each with the directory it would run in.
 *
 * `cd X && node build.js` runs build.js *in X*, so resolving it against the session's own working
 * directory reads a different file — or no file, which then got reported as an unreadable script
 * and treated as L0 (found in the wild 2026-12-03, on a real approval for a build script).
 *
 * Only `cd` is tracked. Anything cleverer (`pushd`, a subshell, a variable) would be guessing, and
 * the guessing would happen on the path that decides whether a file is read at all.
 */
export function scriptsInCommand(command, base) {
	const text = String(command === undefined || command === null ? '' : command);
	const start = typeof base === 'string' ? base : '';
	let dir = start;
	const out = [];
	// Statements in order: a `cd` only affects what comes after it.
	for (const piece of text.split(/&&|\|\||[;\n]/)) {
		const statement = piece.trim();
		if (statement === '') continue;
		const cd = /^cd\s+(.+)$/.exec(statement);
		if (cd !== null) {
			const target = cd[1].trim().replace(/^["']|["']$/g, '');
			if (target !== '' && target.startsWith('$') === false && target.startsWith('`') === false) dir = target;
			continue;
		}
		// `cmd /c build.bat` hides the real command one level down. Unwrapped before the interpreter
		// matcher runs, so the .bat is read like any other shell file.
		const called = CMD_CALL.exec(statement);
		if (called !== null) {
			const inner = called[1].trim().replace(/^["']|["']$/g, '');
			if (inner !== '') {
				for (const name of scriptArgumentsOf(inner)) out.push({ name, dir });
				for (const name of bareScriptsOf(inner)) {
					if (out.some((item) => item.name === name) === false) out.push({ name, dir });
				}
				continue;
			}
		}
		for (const name of scriptArgumentsOf(statement)) out.push({ name, dir });
		// A script run by association rather than by an interpreter.
		for (const name of bareScriptsOf(statement)) {
			if (out.some((item) => item.name === name) === false) out.push({ name, dir });
		}
	}
	return out;
}
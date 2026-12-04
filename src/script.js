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
	const isJs = options.language !== 'shell';
	// Spans are computed once for the whole file: `codeSpansOf` walks the source, so asking it per
	// line would restart the scanner on every iteration and lose the multi-line state.
	const spans = isJs ? codeSpansOf(text) : [];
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
		for (const entry of HARD_RISK_PATTERNS) {
			for (const pattern of entry.patterns) {
				pattern.lastIndex = 0;
				if (pattern.test(trimmed) === false) continue;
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
					const hitAt = trimmed.search(pattern);
					pattern.lastIndex = 0;
					const absolute = hitAt < 0 ? lineStart : lineStart + (raw.length - raw.trimStart().length) + hitAt;
					const kind = spanKindAt(spans, absolute);
					// A regex literal is source, not a command: `/rm -rf \//` matches the text, it does not
					// run it. This project writes such patterns into its own rule table.
					if (kind === 'comment' || kind === 'regex') continue;
					if (kind === 'string' && handsToExecutor(text, absolute) === false) continue;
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
		const tailStart = match.index + match[0].length;
		const tail = text.slice(tailStart).split(/[;&|\n]/)[0];
		pattern.lastIndex = tailStart + tail.length;
		const words = tail.split(/\s+/).filter((word) => word !== '');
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
		out.push(first);
	}
	return out;
}

/** How to scan a script: only JavaScript gets the literal scanner, everything else is text. */
export function languageOf(name) {
	return /\.[cm]?[jt]sx?$/i.test(String(name)) ? 'js' : 'shell';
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
		for (const name of scriptArgumentsOf(statement)) out.push({ name, dir });
	}
	return out;
}
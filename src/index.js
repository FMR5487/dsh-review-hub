/**
 * dsh-review-hub — Host half.
 *
 * One answerer on the `approval/request` waterfall. Because this plugin is the
 * only place that may decide, `decidedBy` is recorded as a fact:
 *   memory   -> this plugin let a learned operation through
 *   ai       -> this plugin's reviewer let it through (P2)
 *   human    -> we delegated and the chain-terminal client prompt answered
 *   external -> we delegated and something else answered before the human did
 *   fallback -> the chain produced no grant
 *
 * Hard rules: never append session events, never throw into the chain, and always
 * `return next()` when we do not decide — otherwise the human prompt never sees
 * the request and it fails closed as unavailable.
 */
import { randomUUID } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { createStore, fileFingerprintOf, filePathOf, fingerprintOf, splitRoute } from './store.js';
import { diffStatsFor } from './routes.js';
import { classify, DEFAULT_TOOLS_POLICY, isSecretLike, isUnjudgedTool, toolsPolicyOf } from './policy.js';
import { SCRIPT_DIGEST_MAX_CHARS, SCRIPT_MAX_BYTES, digestOf, languageOf, packageScriptNameOf, packageScriptOf, pythonModuleOf, pythonModulePath, runsOpaqueCode, scanScript, scriptsInCommand } from './script.js';
import { parseRules, matchRule, resolveRules } from './rules.js';
import { BUILTIN_RULES, builtinRules } from './builtinRules.js';
import { createRuleTexts, ensureExampleRuleFile, ensureGlobalRuleFile, readRuleFile, refForRule, textForRule, ruleFileFor, workspaceKeyOf } from './ruleFiles.js';
import { classifyAgent, clampByAgent } from './agentPolicy.js';
import { argumentKeysOf, evidenceFor, eventsOf, parseEscalation, redactText, toolBriefOf } from './evidence.js';
import { contextFor } from './context.js';
import { environmentOf, workingDirectoryOf } from './env.js';
import { createReviewer } from './review.js';
import { createSnapshot } from './snapshot.js';
import { createCatalog } from './catalog.js';
import { registerRoutes } from './routes.js';

export const name = 'review-hub';
export const inject = ['approval'];

/** Read once from package.json: a hand-maintained constant always drifts. */
const VERSION = (function () {
	try {
		const pkg = createRequire(import.meta.url)('../package.json');
		return typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : '0.0.0';
	} catch {
		return '0.0.0';
	}
})();
/** The longest command text a row keeps; past this the row says it was cut. */
const ARGS_TEXT_MAX = 4000;
/** A human click cannot arrive this fast; anything faster came from another answerer. */
const HUMAN_MIN_MS = 300;

let activeStore;
	/** The host's session service, if this host has one: gives a session's workspace. */
	let sessionsService;
let activeReviewer;
/** Rule texts for the ledger's `ruleRef`; created with the store root in apply(). */
let ruleTexts;
/** Which tools and action values the ledger proves exist; refreshed on a timer. */
let ruleEvidence = { tools: [], actions: {} };
let ruleEvidenceAt = 0;
let activeSnapshot;
let agentsService;
/** Resolved lazily: `llm` is an optional service and must not gate the mount. */
let llmService;
/** The context read behind getLlm(): installed by apply(), dropped on teardown. */
let llmAccessor;
/**
 * Provider ids the host knows, cached because parsing a pinned `reviewerModel`
 * only needs the id set. A provider id may itself contain a '/', so the list is
 * what decides where the pinned route is cut.
 */
const PROVIDER_IDS_TTL_MS = 30000;
let llmProviderIds = [];
let llmProviderIdsAt = 0;
let answererRegistered = false;
let routeCount = 0;
const pending = new Map();
const counters = { asked: 0, memory: 0, ai: 0, human: 0, external: 0, fallback: 0 };
/**
 * Provider/model lanes this plugin has actually seen a turn use. The settings
 * menu offers these instead of guessing a catalog: a route no session ever
 * opened cannot be verified, and a hand-typed one silently degrades.
 */
const observedRoutes = new Set();

export function observedReviewRoutes() {
	return [...observedRoutes];
}

/**
 * What each tool *is*, learned from the tool waterfall because the approval request does not
 * carry it. Keyed by tool name, bounded: the set of tool names is small but a plugin is not
 * the only source of them, so an unbounded map would be a leak with no upside.
 */
const TOOL_BRIEF_MAX = 200;
const toolBriefs = new Map();

/**
 * Tell the panel that the agent is now waiting on the human. Fire-and-forget: the announce
 * channel is the same one pending rows use, and a missing store simply means nobody listens.
 */
function noteIfAsking(exec) {
	try {
		const name = nonEmptyTool(exec);
		if (ASK_TOOLS.has(name) === false) return;
		const args = exec?.arguments ?? exec?.args ?? exec?.input;
		const sessionId = sessionOfExec(exec);
		const entry = {
			sessionId: sessionId,
			question: askTextOf(args),
			limit: askLimitOf(args),
			at: Date.now(),
		};
		rememberAsk(entry);
		activeStore?.announce?.({ kind: 'ask', ...entry });
	} catch {
		/* an observation must never block the tool it observes */
	}
}

/**
 * The question is over when that tool call finishes — answered, cancelled, failed, all the same.
 *
 * Without this the server keeps handing the question to every poller until its `limit` runs out,
 * and a client that switched sessions in between has no way to tell it was answered
 * (2026-11-25).
 */
function noteAskSettled(exec) {
	try {
		if (ASK_TOOLS.has(nonEmptyTool(exec)) === false) return;
		const sessionId = sessionOfExec(exec);
		if (sessionId === '') return;
		if (asks.delete(sessionId) === false) return;
		activeStore?.announce?.({ kind: 'ask-done', sessionId: sessionId, at: Date.now() });
	} catch {
		/* same rule: an observation is never a failure mode */
	}
}

function nonEmptyTool(exec) {
	const name = exec?.tool?.name ?? exec?.name ?? exec?.toolName;
	return typeof name === 'string' ? name : '';
}

function sessionOfExec(exec) {
	const id = exec?.agent?.id ?? exec?.agent?.session?.id ?? exec?.sessionId ?? exec?.session?.id;
	return typeof id === 'string' ? id : '';
}

/** Learn (or refresh) one tool's description and top-level parameter names from `exec.tool`. */
function rememberTool(exec) {
	try {
		const tool = exec?.tool;
		const name = typeof tool?.name === 'string' && tool.name !== '' ? tool.name : '';
		if (name === '') return;
		const description = toolBriefOf(tool?.description);
		const keys = argumentKeysOf(tool?.parameters);
		if (description === '' && keys === '') return;
		toolBriefs.delete(name);
		toolBriefs.set(name, { description, keys });
		if (toolBriefs.size > TOOL_BRIEF_MAX) toolBriefs.delete(toolBriefs.keys().next().value);
	} catch {
		/* a tool without a readable definition simply stays unknown */
	}
}

/**
 * Tools that mean "the agent stopped and is waiting for the human", observed on the same
 * waterfall as everything else. A tool name is the only reliable signal here: assistant text
 * asking a question looks exactly like assistant text describing one, and a false positive
 * teaches people to ignore the notification (2026-11-25).
 */
const ASK_TOOLS = new Set(['ask_user_question']);

/**
 * The question each session is waiting on, kept server-side.
 *
 * The live stream is closed while the window is hidden — which is exactly when a toast is
 * wanted — so an event that exists only as an SSE frame reaches nobody at the one moment it
 * matters. Keeping the last ask per session makes it pollable, the same way pending rows
 * already are (2026-11-25, after a report of "not one toast").
 */
const asks = new Map();
const ASK_MAX_SESSIONS = 64;

function rememberAsk(entry) {
	asks.delete(entry.sessionId);
	asks.set(entry.sessionId, entry);
	if (asks.size <= ASK_MAX_SESSIONS) return;
	const oldest = asks.keys().next();
	if (oldest.done !== true) asks.delete(oldest.value);
}

/** Live asks only: an expired question is not "still waiting", it is gone. */
function asksNow() {
	const now = Date.now();
	const out = [];
	for (const [sessionId, entry] of asks) {
		const life = Number(entry.limit) > 0 ? Number(entry.limit) : 60000;
		if (now - Number(entry.at) > life) {
			asks.delete(sessionId);
			continue;
		}
		out.push(entry);
	}
	return out;
}

/**
 * How long the question should stay on screen, when the call says so.
 *
 * The host may bound a question's lifetime; that bound is the only honest source for the
 * card's own lifetime, so it travels with the event instead of being re-guessed downstream.
 * Absent or unusable, 0 means "use the panel's default".
 */
function askLimitOf(args) {
	try {
		const raw = args?.limit ?? args?.limitMs ?? args?.timeoutMs;
		const value = Number(raw);
		if (Number.isFinite(value) === false || value <= 0) return 0;
		return Math.min(600000, Math.max(5000, Math.round(value)));
	} catch {
		return 0;
	}
}

/** First line of the first question, so a toast says what is being asked, not that one exists. */
function askTextOf(args) {
	try {
		const list = Array.isArray(args?.questions) ? args.questions : [];
		const first = list[0];
		const raw = typeof first?.question === 'string' ? first.question : (typeof args?.question === 'string' ? args.question : '');
		const line = String(raw).replace(/\s+/g, ' ').trim();
		return line.length > 80 ? line.slice(0, 80) + '…' : line;
	} catch {
		return '';
	}
}

/** '' for a tool we never saw; the reviewer is told nothing rather than told a guess. */
function toolBriefFor(name) {
	const brief = toolBriefs.get(name);
	return brief === undefined ? { description: '', keys: '' } : brief;
}

function sessionOf(request) {
	const id = request?.agent?.id;
	return id === undefined || id === null ? '' : String(id);
}

function syncSettings() {
	return activeStore === undefined ? {} : activeStore.settingsSnapshot();
}

/**
 * One boolean setting as this session sees it. A session key in the `...Local` map wins —
 * the presence of the key is the decision, so `false` must not fall through to the global.
 */
/**
 * Does this directory look like a git working tree? One `existsSync`, no process spawn — and
 * the answer changes how a `git reset` should read.
 */
export function isGitDir(dir) {
	if (typeof dir !== 'string' || dir === '') return undefined;
	try {
		return existsSync(join(dir, '.git'));
	} catch {
		return undefined;
	}
}

/**
 * The settings one session should actually use.
 *
 * A session that keeps its own snapshot replaces the global value for every field that snapshot
 * carries — and only those: a field it never mentioned still follows the global, so adding a
 * setting later does not silently pin every existing session to a stale default.
 */
export function settingsForSession(settings, sessionId) {
	const id = typeof sessionId === 'string' ? sessionId : '';
	const table = settings === null || settings === undefined ? undefined : settings.sessionLocal;
	if (id === '' || table === null || typeof table !== 'object') return settings;
	const own = table[id];
	if (own === null || typeof own !== 'object') return settings;
	return { ...settings, ...own };
}

export function settingForSession(settings, sessionId, field, localField) {
	// The map name is not always "<field>Local" (aiContextEnabled lives in aiContextLocal), so
	// the caller names it; the suffix is only the default.
	const name = typeof localField === 'string' && localField !== '' ? localField : field + 'Local';
	const map = settings === null || settings === undefined ? undefined : settings[name];
	const id = typeof sessionId === 'string' ? sessionId : '';
	if (id !== '' && map !== null && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, id)) {
		return map[id] === true;
	}
	return (settings === null || settings === undefined ? undefined : settings[field]) === true;
}

/**
 * The scripts this approval is about to run, read once, before anyone is asked.
 *
 * `node test.js` reaches L0 as a clean command line, so L0 passes it and the reviewer is handed
 * the same clean line. Whatever `test.js` does is invisible to both. Reading it here is the only
 * place that can change: the approval seam has the arguments, and the file still exists.
 *
 * Synchronous on purpose. `classify()` is a pure function on the approval hot path, called before
 * any promise is created; making this async would move L0 behind an await and let the reviewer
 * start first. Measured cost: about 1 ms for stat + read + scan at the 64 KB cap.
 */
function scriptsFor(toolName, argsText, cwd) {
	const found = scriptPathsOf(argsText, cwd);
	if (found.length === 0) return [];
	// An entry that already carries `script` came from package.json, which was read while resolving
	// the path; reading it again from disk would try to open package.json as the script itself.
	return found.slice(0, 3).map(function (item) {
		return typeof item.script === 'string' ? item : readOneScript(item);
	});
}

/** The command line of a call, or '' when it has none. */
function shellOf(argsText) {
	try {
		const payload = JSON.parse(typeof argsText === 'string' ? argsText : '');
		return payload !== null && typeof payload === 'object' && typeof payload.command === 'string' ? payload.command : '';
	} catch {
		return '';
	}
}

/** The directory a command line has cd'd into by its last statement. */
function lastDirectoryOf(command, base) {
	let dir = typeof base === 'string' ? base : '';
	for (const piece of String(command === undefined || command === null ? '' : command).split(/&&|\|\||[;\n]/)) {
		const cd = /^\s*cd\s+(.+?)\s*$/.exec(piece);
		if (cd === null) continue;
		const target = cd[1].trim().replace(/^["']|["']$/g, '');
		if (target !== '' && target.startsWith('$') === false && target.startsWith('`') === false) dir = target;
	}
	return dir;
}
/** The directory part of a path, without pulling in the path module for one call. */
function dirOf(path) {
	const text = String(path === undefined || path === null ? '' : path);
	const at = Math.max(text.lastIndexOf('/'), text.lastIndexOf('\\'));
	return at <= 0 ? '' : text.slice(0, at);
}
/** The files this call will execute, as paths we can actually open. */
function scriptPathsOf(argsText, cwd) {
	const text = typeof argsText === 'string' ? argsText : '';
	if (text === '') return [];
	let payload = null;
	try {
		payload = JSON.parse(text);
	} catch {
		return [];
	}
	if (payload === null || typeof payload !== 'object') return [];
	// `run_code` carries its code inline, so there is no file to open: the code *is* the script,
	// and L0 already reads it (that is what the JavaScript delete class is for).
	const shell = typeof payload.command === 'string' ? payload.command : '';
	if (shell === '') return [];
	// The directory the *last* statement runs in. `cd .probe && python -m mypkg` names a package
	// beside the cd target, not beside the session; scriptsInCommand already tracks that, and the
	// module and package lookups below have to use the same answer or they read the wrong tree
	// (found in the field 2026-12-05: `cd .probe && python -m mypkg` was never read at all).
	const base = typeof cwd === 'string' ? cwd : '';
	const effective = lastDirectoryOf(shell, base);
	// `python -m pkg` names a module. A package sitting in the working directory is one stat away
	// (`<cwd>/pkg/__main__.py`); a third-party one would need Python's own import machinery to
	// find, and guessing at that reads the wrong file — so it stays an opaque runner.
	const moduleName = pythonModuleOf(shell);
	if (moduleName !== '') {
		const entry = pythonModulePath(effective, moduleName);
		if (entry !== '') {
			const resolved = readPythonModule(entry, moduleName);
			if (resolved !== undefined) return [resolved];
		}
	}
	// `npm run build` names a script, not a file. Resolving it through package.json turns "runs
	// something nobody can see" into a command the normal reader can judge — and one level of
	// forwarding is followed, because `"prod": "npm run build:prod"` is how these are written.
	const scriptName = packageScriptNameOf(shell);
	if (scriptName !== '') {
		const pkgPath = effective === '' ? 'package.json' : join(effective, 'package.json');
		const resolved = readPackageScript(pkgPath, scriptName);
		if (resolved !== undefined) return [resolved];
	}
	const out = [];
	// `cd X && node build.js` runs the script in X, so the directory travels with each name:
	// resolving against the session's own cwd read a different file, or none, and "no file" then
	// reached the ledger as an unreadable script reported as L0 (2026-12-03).
	for (const item of scriptsInCommand(shell, base)) {
		const absolute = absoluteScriptPath(item.name, item.dir);
		if (absolute === '') continue;
		if (out.some((entry) => entry.absolute === absolute)) continue;
		out.push({ path: item.name, absolute });
	}
	return out;
}

/** Absolute path for a script argument, or '' when it cannot be resolved. */
function absoluteScriptPath(path, cwd) {
	const raw = String(path).replace(/^["']|["']$/g, '');
	if (raw === '') return '';
	if (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw)) return raw;
	if (cwd === '') return '';
	try {
		return join(cwd, raw);
	} catch {
		return '';
	}
}

/**
 * The command a package script runs, read from package.json beside the working directory.
 *
 * Returns an entry shaped like a script file so the rest of the pipeline does not care which of the
 * two it is holding: `script` carries the command text, and the reader scans it exactly as it scans
 * a .sh. A script it cannot resolve stays an opaque runner, which the reviewer is told about.
 */
function readPackageScript(pkgPath, scriptName) {
	let text = '';
	try {
		const info = statSync(pkgPath);
		if (info.isFile() !== true || info.size > SCRIPT_MAX_BYTES) return undefined;
		text = readFileSync(pkgPath, 'utf8');
	} catch {
		return undefined;
	}
	const found = packageScriptOf(text, scriptName);
	if (found === undefined || found.command === '') return undefined;
	const entry = {
		path: pkgPath,
		name: 'npm run ' + scriptName,
		script: found.command,
		// The command, not the .json: `languageOf('package.json')` would say shell, and shell is
		// right for a command line.
		language: 'shell',
		bytes: found.command.length,
	};
	// One step further down, and only one: `"clean": "node danger.js"` is a command line whose
	// own script has to be read, or the package script is a dead end that hides whatever it runs.
	// A `node x.js` in there is exactly the shape the rest of this file already knows how to
	// follow, so it is handed back to the same reader rather than re-implemented here.
	const nested = scriptsInCommand(found.command, dirOf(pkgPath));
	if (nested.length > 0) {
		const inner = readOneScript({ path: nested[0].name, absolute: absoluteScriptPath(nested[0].name, nested[0].dir) });
		if (typeof inner.script === 'string') entry.nested = { file: inner.name, line: 0, script: inner.script, bytes: inner.bytes };
		else if (typeof inner.unread === 'string') entry.nested = { file: inner.name, unread: inner.unread };
	}
	return entry;
}
/**
 * A local Python package's `__main__.py`, read like any other script.
 *
 * Returns undefined when the file is not there, which keeps the call an opaque runner: a package
 * this cannot find is a package this cannot vouch for.
 */
function readPythonModule(entryPath, moduleName) {
	let text = '';
	let bytes = 0;
	try {
		const info = statSync(entryPath);
		if (info.isFile() !== true || info.size > SCRIPT_MAX_BYTES) return undefined;
		bytes = info.size;
		text = readFileSync(entryPath, 'utf8');
	} catch {
		return undefined;
	}
	return { path: entryPath, name: 'python -m ' + moduleName, script: text, bytes, language: 'py' };
}
/** Read one script within every limit, and say why when it cannot be read. */
function readOneScript(entry) {
	const name = entry.path.split(/[\\/]/).pop() || entry.path;
	const base = { path: entry.absolute, name };
	// A credential path is never read: its contents must not enter a regex, a prompt or a row.
	if (isSecretLike(entry.absolute) === true) return { ...base, unread: 'secret-path' };
	try {
		const info = statSync(entry.absolute);
		if (info.isFile() !== true) return { ...base, unread: 'not-a-file' };
		if (info.size > SCRIPT_MAX_BYTES) return { ...base, unread: 'too-large', bytes: info.size };
		const buffer = readFileSync(entry.absolute);
		// A binary file turns the scanner into a noise generator and the reviewer into a reader of
		// garbage. NUL is the cheap standard test, and it fails toward "nothing was read".
		if (buffer.includes(0) === true) return { ...base, unread: 'binary', bytes: info.size };
		return { ...base, script: buffer.toString('utf8'), bytes: info.size };
	} catch (error) {
		const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'error';
		return { ...base, unread: code === 'ENOENT' ? 'missing' : code };
	}
}

/** The pending map is what the composer hint polls; it must not outlive a request. */
function pendingRow(request, id, started, extra) {
	const row = {
		id,
		startedAt: started,
		sessionId: sessionOf(request),
		toolName: typeof request?.toolName === 'string' ? request.toolName : '',
	};
	if (typeof request?.callId === 'string' && request.callId !== '') row.callId = request.callId;
	// The escalation sentence in front of the arguments and the boilerplate after them say
	// nothing about this call; the row shows the operation, and the mode gets its own field.
	if (typeof extra?.operation === 'string' && extra.operation !== '') row.reason = extra.operation.slice(0, 240);
	else if (typeof request?.reason === 'string') row.reason = request.reason.slice(0, 240);
	if (typeof extra?.mode === 'string' && extra.mode !== '') row.reqMode = extra.mode;
	if (extra?.argsSummary !== undefined) row.argsSummary = extra.argsSummary;
	row.riskLevel = extra?.riskLevel ?? 'unknown';
	if (extra?.riskRule !== undefined) row.riskRule = extra.riskRule;
	// Carried on the *pending* row too, not just the finished one: the card that asks the human is
	// drawn from this row, and "hit L0" without the file and line is a red label over a command
	// that looks innocent.
	if (extra?.scriptHit !== undefined) row.scriptHit = extra.scriptHit;
	return row;
}

/** The provider/model of the requesting turn, from the session's own request headers. */
export function latestRoute(session) {
	try {
		const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events;
		if (Array.isArray(events) === false) return undefined;
		for (let index = events.length - 1; index >= 0; index -= 1) {
			const event = events[index];
			if (event?.type !== 'request/header') continue;
			const config = event.data?.header?.config;
			const provider = config?.provider;
			const model = config?.model;
			if (typeof provider === 'string' && provider !== '' && typeof model === 'string' && model !== '') return { provider, model };
		}
	} catch {
		/* a session without events simply has no route */
	}
	return undefined;
}

/**
 * The human-facing name of a session.
 *
 * A session's title is not a property — the host records it as a `session/title` event
 * in the session log (`{"type":"session/title","data":{"title":"装插件"}}`), so the only
 * reliable read is the event list, the same way `latestRoute()` reads the request lane.
 * Field probes stay first because they are free when a version does expose one.
 */
export function titleOfSession(agent) {
	try {
		const session = agent?.session;
		const candidates = [
			session?.title, session?.name, session?.meta?.title, session?.meta?.name,
			session?.descriptor?.title, session?.descriptor?.name,
			session?.header?.title, session?.displayName,
			agent?.title, agent?.name, agent?.meta?.title,
		];
		for (const candidate of candidates) {
			if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim().slice(0, 80);
		}
		const events = typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : session?.events;
		if (Array.isArray(events) === false) return '';
		for (let index = events.length - 1; index >= 0; index -= 1) {
			const event = events[index];
			if (event?.type !== 'session/title') continue;
			const title = event.data?.title;
			if (typeof title === 'string' && title.trim() !== '') return title.trim().slice(0, 80);
		}
	} catch {
		/* an unreadable session falls back to the id tail on the client */
	}
	return '';
}

/** The `llm` service, feature-detected: absent, undeclared and throwing are the same state. */
function getLlm() {
	if (llmService !== undefined) return llmService;
	try {
		return llmAccessor === undefined ? undefined : llmAccessor();
	} catch {
		return undefined;
	}
}

/** Provider ids from the host catalog, cached: `listProviders` is not free. */
function cachedProviderIds() {
	const now = Date.now();
	if (llmProviderIds.length > 0 && now - llmProviderIdsAt < PROVIDER_IDS_TTL_MS) return llmProviderIds;
	const ids = [];
	try {
		const llm = getLlm();
		if (llm !== null && llm !== void 0 && typeof llm.listProviders === 'function') {
			for (const provider of llm.listProviders() ?? []) {
				const id = typeof provider?.id === 'string' ? provider.id.trim() : '';
				if (id !== '') ids.push(id);
			}
		}
	} catch {
		/* no catalog is a normal state: the observed lanes still name their providers */
	}
	llmProviderIds = ids;
	llmProviderIdsAt = now;
	return ids;
}

/** Catalog ids plus every provider an observed lane proves exists. */
function knownProviderIds() {
	const ids = new Set(cachedProviderIds());
	for (const lane of observedRoutes) {
		const at = lane.indexOf('/');
		if (at > 0) ids.add(lane.slice(0, at));
	}
	return [...ids];
}

/**
 * The lane this approval uses: the session's own pin -> the global pin -> the turn's
 * own route.
 *
 * `settings.reviewerModelLocal` is keyed by session id and the *presence* of the key
 * is the decision: `''` means "follow this session's own lane", so it returns
 * undefined and must never fall back to the global pin. `splitRoute()` (./store.js)
 * cuts the pin; the order below is the same one src/routes.js computes for the
 * panel's `next`, and the two resolvers must stay in step.
 */
export function routeOf(request, settings, providerIds = []) {
	const sessionId = sessionOf(request);
	const local = settings?.reviewerModelLocal;
	if (local !== null && typeof local === 'object' && Object.prototype.hasOwnProperty.call(local, sessionId)) {
		const localPin = typeof local[sessionId] === 'string' ? local[sessionId] : '';
		return localPin.trim() === '' ? undefined : splitRoute(localPin, providerIds);
	}
	const pinned = typeof settings?.reviewerModel === 'string' ? settings.reviewerModel.trim() : '';
	if (pinned !== '') {
		const cut = splitRoute(pinned, providerIds);
		if (cut !== undefined) return cut;
	}
	return latestRoute(request?.agent?.session);
}

/**
 * L3: ask the reviewer, but only for tools whose tier is 'ai'. Anything other
 * than a clean allow returns undefined-or-ask and the human prompt takes over.
 */
async function maybeReview(input) {
	if (activeReviewer === undefined) return undefined;
	if (input.tier !== 'ai') return undefined;
	const settingsNow = input.settings ?? {};
	const localAi = settingsNow.aiEnabledLocal === null || typeof settingsNow.aiEnabledLocal !== 'object' ? {} : settingsNow.aiEnabledLocal;
	const aiOn = Object.prototype.hasOwnProperty.call(localAi, String(input.sessionId ?? '')) ? localAi[String(input.sessionId ?? '')] === true : settingsNow.aiEnabled === true;
	if (aiOn !== true) return undefined;
	let prior = 0;
	if (input.fp !== undefined && input.store !== undefined) {
		const entry = await input.store.memoryEntry(input.sessionId, input.fp).catch(() => undefined);
		prior = entry === undefined ? 0 : Number(entry.count) || 0;
	}
	const route = routeOf(input.request, input.settings, knownProviderIds());
	if (route !== undefined && typeof route.provider === 'string' && typeof route.model === 'string') {
		observedRoutes.add(route.provider + '/' + route.model);
		if (observedRoutes.size > 40) observedRoutes.delete(observedRoutes.values().next().value);
	}
	return activeReviewer.review({
		sessionId: input.sessionId,
		toolName: input.toolName,
		agentKind: input.agentKind,
		// This wrapper rebuilds the input for the reviewer: anything not listed here never
		// reaches it, which is why the probe reported an empty tier even though the caller
		// passed one.
		tier: input.tier,
		// The operation, not the host's escalation sentence around it: the mode is a separate
		// field below, and the boilerplate that follows the arguments describes the tool.
		reason: input.reason !== undefined ? input.reason : input.request?.reason,
		summary: input.evidence?.argsSummary,
		reqMode: input.reqMode,
		toolBrief: input.brief?.description,
		argKeys: input.brief?.keys,
		context: input.ctx?.text,
		ctxRedactions: input.ctx?.redactions,
		env: input.env,
		scriptDigest: input.scriptDigest,
		runsScript: input.runsScript === true,
		priorApprovals: prior,
		// The verdict cache is shared across sessions on purpose (the same operation
		// in a new session is still the same operation); memory counts stay
		// session-scoped, which is a different mechanism with a different risk.
		cacheKey: input.fp === undefined ? undefined : [String(input.agentKind ?? 'unknown'), String(input.fp)].join('\u0000'),
		route,
	});
}

async function decideMemory(store, sessionId, fp, settings) {
	if (settings?.memoryEnabled !== true || fp === undefined || sessionId === '') return undefined;
	const entry = await store.memoryEntry(sessionId, fp).catch(() => undefined);
	if (entry === undefined) return undefined;
	const count = Number(entry.count) || 0;
	if (count < Math.max(1, Number(settings.threshold) || 3)) return undefined;
	return { entry, count };
}

/**
 * One approval. Records exactly one row, whichever branch answered.
 * @returns the chain's outcome, unchanged.
 */
/**
 * The rules that apply to this session, already validated against the ledger.
 *
 * Returns an empty list when the feature is off, the file is absent, or the file is broken —
 * a rule file must never be able to break an approval. A broken file is reported through the
 * settings panel (the parse error is kept on `lastRuleError`), not thrown into the chain.
 */
/**
 * The workspace of one session, straight from the host's own record.
 *
 * Cheaper and more accurate than deriving it from the ledger: the header exists from the first
 * moment, while a ledger row only carries a workspace once an approval has happened.
 */
function workspaceOfSession(sessionId) {
	const id = typeof sessionId === 'string' ? sessionId : '';
	if (id === '' || sessionsService === undefined) return '';
	try {
		const session = sessionsService.get(id);
		const cwd = session?.header?.cwd;
		return typeof cwd === 'string' ? cwd : '';
	} catch {
		return '';
	}
}

async function rulesForSession(sessionId, events, settings) {
	if (settings?.rulesEnabled !== true || activeStore === undefined) return { rules: [], error: '', builtins: [] };
	const cwd = workspaceOfSession(sessionId) || workingDirectoryOf(events);
	const key = workspaceKeyOf(cwd);
	const path = ruleFileFor(activeStore.root, key, true);
	const text = await readRuleFile(path);
	// A workspace file that exists replaces the global one outright (no merging): one place to
	// look when asking "which rule let this through".
	const chosen = text !== '' ? text : await readRuleFile(ruleFileFor(activeStore.root, '', true));
	const builtins = builtinRules();
	if (chosen === '') return { rules: builtins, error: '', builtins };
	const parsed = parseRules(chosen);
	if (parsed.error !== undefined) return { rules: builtins, error: parsed.error, builtins };
	// Builtins are already known to be valid: they ship with the plugin.
	const resolved = resolveRules(parsed.rules, ruleEvidenceCache());
	return { rules: builtins.concat(resolved.rules), error: resolved.rejected.length === 0 ? '' : resolved.rejected.map(function (item) { return item.why; }).join('；'), builtins };
}

/**
 * Record what this rule means, and return the ref the ledger row carries.
 *
 * The ref is content-addressed, so a rule that fires a hundred times stores its text once.
 * A failure here must never change the decision: the ref is evidence, not judgement.
 */
async function rememberRule(rule, ruleSet) {
	const isBuiltin = typeof rule?.builtinId === 'string' && rule.builtinId !== '';
	const ref = refForRule(rule, isBuiltin ? rule.builtinId : '');
	if (ruleTexts !== undefined) {
		try {
			await ruleTexts.remember(ref, textForRule(rule, isBuiltin ? rule.builtinId : ''));
		} catch {
			/* the row keeps the ref; a missing text is a lookup miss, not a wrong decision */
		}
	}
	return ref;
}

/** The human-readable reason for a rule, for the ledger. */
function ruleReasonOf(rule) {
	const note = rule !== null && rule !== undefined && typeof rule.note === 'object' && rule.note !== null ? rule.note : undefined;
	if (note !== undefined && typeof note.zh === 'string' && note.zh !== '') return note.zh;
	const text = typeof rule?.reason === 'string' ? rule.reason : '';
	// A user-written reason is already a sentence; a builtin key without a note is not.
	return text.startsWith('builtin.') ? text.slice(8) : text;
}

/** Cached: rebuilding the evidence set walks every row, and rules are consulted per approval. */
function ruleEvidenceCache() {
	const now = Date.now();
	if (now - ruleEvidenceAt < 60000) return ruleEvidence;
	ruleEvidenceAt = now;
	if (activeStore !== undefined) {
		void activeStore.ruleEvidence().then(function (value) { ruleEvidence = value; }, function () { /* keep the old snapshot */ });
	}
	return ruleEvidence;
}

async function answerer(request, next) {
	if (typeof next !== 'function') return Promise.resolve('unavailable');
	const id = randomUUID();
	const started = Date.now();
	const sessionId = sessionOf(request);
	const toolName = typeof request?.toolName === 'string' ? request.toolName : '';
	const callId = typeof request?.callId === 'string' && request.callId !== '' ? request.callId : undefined;
	// A session that keeps its own snapshot overrides the global values it carries. Resolved once
	// here, so every downstream reader (memory, rules, the reviewer) sees one consistent view.
	const settings = settingsForSession(syncSettings(), sessionId);
	const store = activeStore;

	const events = eventsOf(request);
	const evidence = evidenceFor(request, events);
	// The host states an escalation as one sentence with the arguments glued in; split it so
	// the row shows the operation and the mode gets a field of its own.
	const escalation = parseEscalation(request?.reason);
	/** Filled only on the AI path; the ledger records what was actually sent. */
	let ctxGiven = { text: '', redactions: 0 };
	let envGiven = '';
	const argsText = typeof evidence.argsText === 'string' ? evidence.argsText : '';
	const fpInfo = argsText === '' || toolName === ''
		? undefined
		: fingerprintOf(toolName, argsText, { ignoreJustification: settings?.fpIgnoreJustification === true });
	const filePath = filePathOf(argsText);
	const fileKey = filePath === '' || sessionId === '' ? '' : sessionId + '\u0000' + filePath;
	// Global file-level mode: "the same file" is the operation. Everything downstream
	// (memory rows, the threshold, the auto-pass) then counts per file instead of per
	// exact edit — which is exactly the trade the switch states.
	const fileMode = settings?.fileFingerprint === true && filePath !== '';
	const fp = fpInfo === undefined ? undefined : (fileMode === true ? fileFingerprintOf(toolName, filePath) : fpInfo.fp);
	const agentKind = classifyAgent(request?.agent);
	// Read what this call is about to run, before deciding anything.
	//
	// Unconditional on purpose: this is not a preference, it is whether L0 can see. A setting here
	// would mean "you may blind the layer that exists to catch the worst case", and the user who
	// turned it off for speed would believe they had made a considered trade. What they would have
	// done is made `node danger.js` look reviewed while nothing read it.
	const scripts = scriptsFor(toolName, argsText, workspaceOfSession(sessionId) || workingDirectoryOf(events));
	const scriptHits = [];
	const unreadScripts = [];
	const scriptDigests = [];
	for (const item of scripts) {
		if (typeof item.script !== 'string') {
			// Not reading is not the same as reading nothing dangerous — but it is also not a hard
			// risk. Reporting it as L0 put a red "命中 L0 (unreadable)" on a build script that was
			// merely opened from the wrong directory, which teaches the human to distrust the label.
			// It goes to a human *and* to the reviewer: a person decides, and the reviewer may still
			// have an opinion about the command line itself.
			if (typeof item.unread === 'string') unreadScripts.push({ file: item.name, path: item.path, why: item.unread });
			continue;
		}
		const scan = scanScript(item.script, { language: item.language !== undefined ? item.language : languageOf(item.name) });
		// The path travels with the hit. The row stores a *name*, and a name is not enough to open the
		// file later: the viewer would have to guess the directory, and guessing opens the wrong file.
		// Found by testing the viewer against a real approval — it answered `no-path` (2026-12-06).
		for (const hit of scan.dangerHits) scriptHits.push({ ...hit, file: item.name, path: item.path });
		// The one step down a package script's own command: `"clean": "node danger.js"` runs a file
		// whose contents decide the answer, and stopping at the command line made that file invisible.
		// Its hits are attributed to the file that contains them, not to `npm run clean`.
		if (item.nested !== undefined && typeof item.nested.script === 'string') {
			const inner = scanScript(item.nested.script, { language: languageOf(item.nested.file) });
			for (const hit of inner.dangerHits) scriptHits.push({ ...hit, file: item.nested.file });
		}
		// The digest is a *reviewer* benefit, so it follows the reviewer's switch. L0 above does not.
		if (settings?.scriptDigestEnabled !== false) scriptDigests.push(digestOf(scan, { name: item.name, bytes: item.bytes, runs: scan.runs }));
	}
	const scriptRisk = scriptHits.length === 0 ? undefined : scriptHits[0];
	// Kept on the row so the prompt page can replay the request that was actually sent. The
	// reviewer's copy and this one are the same string, built once.
	const scriptDigest = scriptDigests.join('\n');
	// Did this call name a script at all? Passed to the reviewer so a digest-free request can say
	// "the code was not shown" instead of leaving the reviewer to assume there was nothing to show.
	const runsScript = scripts.length > 0 || runsOpaqueCode(shellOf(argsText));
	const { tier: baseTier, hardRisk, coarse, hardRiskExempt, deleteRelaxed } = classify(toolName, argsText, { toolsPolicy: toolsPolicyOf(settings), credentialExempt: settings?.credentialExemptPaths, deleteRelax: settings?.deleteRelaxEnabled !== false, scriptRisk });
	// Two deterministic blockers, two names: L0 hard risk and L1 coarse keys.
	// Either one means "no AI, no memory, no file switch — a human decides".
	// `coarse` (the D layer) only blocks the reviewer: it is a shape we cannot judge, not a
	// proven danger like L0. Memory and the file switch stay gated by `hardRisk` alone, so a
	// human approving the same call three times can still teach it.
	// `let`, not `const`: a command whose script could not be read is downgraded to a human below,
	// after the read has been attempted. That downgrade exists so an unread script never reaches
	// the reviewer looking as if it had been inspected.
	let tier = clampByAgent(baseTier, agentKind, settings?.agentPolicy);
	// Opt-in per file, and never for a hard-risk call: the switch widens what may
	// auto-pass, it does not disable the deterministic L0 layer.
	// A relaxed delete is L0 in every way that matters except who judges it: it may reach the
	// reviewer, and nothing else. Memory and the file switch would turn it into an auto-pass.
	const softRisk = hardRisk === undefined && deleteRelaxed !== undefined;
	const fileArmed = fileKey !== '' && hardRisk === undefined && softRisk === false
		&& (settings?.fileFingerprint === true || settings?.fileAutoPass?.[fileKey] === true);
	// Record the lane of every request, not only the ones the reviewer sees: the
	// settings menu is built from real lanes, and an AI-off approval still proves one.
	const lane = routeOf(request, settings, knownProviderIds());
	if (lane !== undefined && typeof lane.provider === 'string' && typeof lane.model === 'string') {
		observedRoutes.add(lane.provider + '/' + lane.model);
		if (observedRoutes.size > 40) observedRoutes.delete(observedRoutes.values().next().value);
	}

	const row = pendingRow(request, id, started, {
		operation: escalation.operation,
		mode: escalation.mode,
		argsSummary: evidence.argsSummary,
		riskLevel: hardRisk === undefined && softRisk === false ? 'unknown' : 'high',
		riskRule: hardRisk === undefined ? (softRisk === true ? deleteRelaxed.rule : undefined) : hardRisk.rule,
		// Which script line tripped L0, when one did. Computed above, before the row exists.
		scriptHit: hardRisk !== undefined && hardRisk.script !== undefined
			? { file: hardRisk.script.file, path: hardRisk.script.path, line: hardRisk.script.line, rule: hardRisk.script.rule, text: hardRisk.script.text, why: hardRisk.script.why }
			: undefined,
	});
	row.agentKind = agentKind;
	row.tier = tier;
	if (scriptDigest !== '') row.scriptDigest = scriptDigest;
	// Recorded even when there is no digest: the prompt page needs to tell "this call ran no
	// script" from "this call ran one and the row is too old to have its digest".
	if (runsScript === true) row.runsScript = true;
	// Why the reviewer was never asked, when it never was. Without this the ledger only shows
	// an absent aiSource, which reads as "something went wrong" when it is a designed skip.
	// A script that could not be read. Not a hard risk — writing "命中 L0" over it turned a
	// wrong-directory lookup into a red label on an ordinary build script, and a label that cries
	// wolf is worse than no label. The call still stops: a command whose script nobody read must not
	// reach the reviewer as if it had been inspected.
	if (unreadScripts.length > 0 && tier === 'ai') {
		tier = 'human';
		row.tier = 'human';
		row.aiReviewed = true;
		row.aiSkip = 'script-unread:' + String(unreadScripts[0].why || 'unknown');
		row.scriptUnread = unreadScripts.slice(0, 3);
	}
	if (tier !== 'ai') {
		// A script whose contents tripped L0 says so, with the file and the line: "this command was
		// bounced" is useless without "because the file it runs deletes a directory".
		if (hardRisk !== undefined && hardRisk.script !== undefined) {
			const hit = hardRisk.script;
			row.aiSkip = 'hard-risk:' + String(hardRisk.rule || 'unknown');
			row.scriptHit = { file: hit.file, path: hit.path, line: hit.line, rule: hit.rule, text: hit.text, why: hit.why };
		// Every branch is guarded by "nothing has claimed this yet", not just the hard-risk one.
		// The unread-script block above writes `script-unread:*` and demotes the tier, which lands
		// the row right here — so an unguarded branch did not merely miss a case, it overwrote the
		// one true reason with a generic fallthrough. Three real approvals (2026-12-04, 2026-12-14)
		// read `policy:default` when the cause was a script the reader failed to open.
		} else if (row.aiSkip !== undefined) {
			// The reason is already recorded; a later branch must not relabel it.
		} else if (hardRisk !== undefined) row.aiSkip = 'hard-risk:' + String(hardRisk.rule || 'unknown');
		else if (coarse !== undefined) row.aiSkip = 'coarse-key:' + String(coarse.rule || 'unknown');
		else if (baseTier !== 'ai') row.aiSkip = 'tier:' + String(baseTier || 'human');
		else row.aiSkip = 'policy:' + String(agentKind || 'unknown');
	}
	// Set once the reviewer has answered: the dock/toast waits for it, so the human
	// learns what the AI made of the request at the same moment they are asked.
	row.aiReviewed = tier !== 'ai';
	pending.set(id, row);
	counters.asked += 1;
	activeStore?.announce?.({ kind: 'pending' });

	let outcome = 'unavailable';
	let decidedBy = 'fallback';
	let memoryCount;
	let aiNote;
	// `next()` is the chain's continuation, and it may only be called once per request.
	// Tracking it is what lets the catch below hand a failed call on instead of answering
	// "unavailable" — see the rule at the top of this file.
	let nextCalled = false;
	let humanPromise;
	const ask = function () {
		if (nextCalled !== true) {
			nextCalled = true;
			humanPromise = Promise.resolve().then(function () { return next(); });
		}
		return humanPromise;
	};
	try {
		// Declarative rules. The two halves sit at different depths on purpose: a rule that
		// TIGHTENS (deny/ask) runs before everything else, and a rule that LOOSENS (allow) runs
		// after memory and the file switch — so an `allow` can never skip the L1 coarse screen,
		// which exists precisely for shapes nobody has judged yet.
		const ruleSet = hardRisk === undefined ? await rulesForSession(sessionId, events, settings) : { rules: [], error: '', builtins: [] };
		const denyOrAsk = ruleSet.rules.filter(function (item) { return item.action !== 'allow'; });
		const allowOnly = ruleSet.rules.filter(function (item) { return item.action === 'allow'; });
		const ruleHit = denyOrAsk.length === 0 ? undefined : matchRule(denyOrAsk, toolName, argsText);
		const allowHit = allowOnly.length === 0 ? undefined : matchRule(allowOnly, toolName, argsText);
		// 记忆: a repeatable operation the human already approved N times.
		const hit = hardRisk === undefined && softRisk === false ? await decideMemory(store, sessionId, fp, settings) : undefined;
		const fileHits = fileArmed === false || store === undefined
			? 0
			: await store.fileCount(sessionId, filePath).catch(() => 0);
		if (ruleHit !== undefined && ruleHit.action === 'deny') {
			// A rule deny short-circuits everything: it is the strictest thing a config file may say.
			outcome = 'rejected';
			decidedBy = 'rule';
			row.ruleRef = await rememberRule(ruleHit, ruleSet);
			row.reason = ruleReasonOf(ruleHit);
			row.ruleAction = 'deny';
		} else if (ruleHit !== undefined && ruleHit.action === 'ask') {
			// Still a question for a human, but the file said to ask: record why.
			row.aiSkip = 'rule:ask';
			row.reason = ruleReasonOf(ruleHit);
			row.ruleRef = await rememberRule(ruleHit, ruleSet);
			// Which action this rule carried. The panel renders "规则问人" only for `ask`: a `deny`
			// is a refusal in its own right and must not read as "a person said no".
			row.ruleAction = 'ask';
		}
		if (ruleHit !== undefined && ruleHit.action === 'deny') {
			// (handled above; the chain below must not run)
		} else if (hit !== undefined) {
			outcome = 'allowed-once';
			decidedBy = 'memory';
			memoryCount = hit.count;
			counters.memory += 1;
			// The count stays frozen; the row's "last used" does not.
			if (store !== undefined && fp !== undefined) await store.memoryTouch(sessionId, fp).catch(() => 0);
		} else if (fileArmed === true && fileHits >= Math.max(1, Number(settings.threshold) || 3)) {
			// The human opted this file in: count its approvals, not its contents.
			outcome = 'allowed-once';
			decidedBy = 'memory';
			memoryCount = fileHits;
			row.note = 'file-auto-pass';
			counters.memory += 1;
		} else if (allowHit !== undefined) {
			// A rule allow runs HERE, after memory and the file switch: it loosens, and loosening
			// must not skip the coarse screen above.
			outcome = 'allowed-once';
			decidedBy = 'rule';
			row.ruleRef = await rememberRule(allowHit, ruleSet);
			row.reason = ruleReasonOf(allowHit);
		} else {
			// Invariant: an AI verdict can never overwrite a human one. Two shapes serve it:
			// either the reviewer answers first and we ask the human only on `ask`, or the
			// handover timer fires and the human answers first while the reviewer keeps running
			// — in that case its late answer is recorded as evidence and changes nothing.
			const reviewControl = new AbortController();
			// The last few turns, redacted on the way out: a bare command rarely carries its own
			// intent, and the events are already in hand from the evidence step.
			// Off means 1.2.x behaviour, byte for byte: nothing is built, nothing is sent.
			ctxGiven = settingForSession(settings, sessionId, 'aiContextEnabled', 'aiContextLocal') === true
				? contextFor(events, { turns: settings?.aiContextTurns, tokens: settings?.aiContextTokens })
				: { text: '', redactions: 0, turns: 0 };
			// Where the session stands is already in the log (the host writes a runtime-context
			// snapshot each turn), so this costs nothing but a read.
			if (settingForSession(settings, sessionId, 'aiContextEnabled', 'aiContextLocal') === true
				&& settingForSession(settings, sessionId, 'aiEnvEnabled', 'aiEnvLocal') === true) {
				const cwd = workingDirectoryOf(events);
				envGiven = cwd === '' ? '' : environmentOf(events, { root: cwd, isGit: isGitDir(cwd), argsText });
			}
			const review = maybeReview({ store, sessionId, toolName, agentKind, tier, tierName: tier, settings, request, evidence, fp, reason: escalation.operation, reqMode: escalation.mode, brief: settingForSession(settings, sessionId, 'aiToolBrief', 'aiToolBriefLocal') === true ? toolBriefFor(toolName) : undefined, env: envGiven, ctx: ctxGiven, scriptDigest, runsScript, signal: reviewControl.signal });
			let verdict;
			let humanOutcome;
			let handedOver = false;
			const humanFirstMs = Math.max(0, Number(settings?.humanFirstMs) || 0);
			if (humanFirstMs > 0) {
				let timer;
				const handover = new Promise(function (resolve) {
					timer = setTimeout(function () { resolve('__handover__'); }, humanFirstMs);
				});
				const first = await Promise.race([review, handover]);
				clearTimeout(timer);
				if (first === '__handover__') {
					handedOver = true;
					// Show the human their options now instead of making them wait, but keep the
					// reviewer running: whoever answers first wins. The human only keeps priority
					// when both are ready at the same instant, which this race gives them anyway.
					row.humanAsked = true;
					activeStore?.announce?.({ kind: 'pending' });
					const humanNow = ask();
					const second = await Promise.race([
						review.then(function (value) { return { kind: 'ai', value: value }; }),
						humanNow.then(function (value) { return { kind: 'human', value: value }; }),
					]);
					if (second.kind === 'ai') {
						// The reviewer got there first: its verdict stands, and the panel above is
						// resolved by this decision (the host retires it).
						verdict = second.value;
						// Record it on the row *now*: the card reads aiReviewed to decide between
						// "still thinking" and "has an answer", and waiting for the human left it
						// spinning long after the reviewer had returned.
						row.aiReviewed = true;
						if (verdict !== undefined) {
							row.aiSource = verdict.source;
							if (verdict.risk !== undefined) row.aiRisk = verdict.risk;
							if ((verdict.source === 'ai' || verdict.source === 'cache') && typeof verdict.reason === 'string' && verdict.reason !== '') row.aiReason = verdict.reason.slice(0, 160);
				// A failure carries the message that explains it (timeout / error / unparsed / …).
				// It goes in its own field: `aiReason` means "the reviewer's advice", and every card
				// and filter keys off that meaning.
				// A failure with no message must still say *which* failure: an empty `aiError` is why the
				// 10 erroring rows in one session could not be explained from the ledger.
				if (verdict.source !== 'ai' && verdict.source !== 'cache') row.aiError = String(verdict.reason || verdict.source || 'error').slice(0, 200);
							aiNote = { risk: verdict.risk, reason: verdict.reason, source: verdict.source, asked: verdict.decision !== 'allow', model: verdict.lane, usage: verdict.usage, ms: verdict.latencyMs };
						}
						activeStore?.announce?.({ kind: 'pending' });
						if (!(verdict !== undefined && verdict.decision === 'allow')) {
							// It asked for a human after all: that human is already being asked.
							humanOutcome = await humanNow;
						}
					} else {
						// The human answered first: the reviewer's answer can no longer matter.
						humanOutcome = second.value;
						reviewControl.abort();
						row.aiSource = 'aborted';
						row.aiLate = true;
						activeStore?.announce?.({ kind: 'pending' });
					}
				} else {
					verdict = first;
				}
			} else {
				verdict = await review;
			}
			if (verdict !== undefined) {
				aiNote = { risk: verdict.risk, reason: verdict.reason, source: verdict.source, asked: verdict.decision !== 'allow', model: verdict.lane, usage: verdict.usage, ms: verdict.latencyMs };
			}
			row.aiReviewed = true;
			// AI-eligible but the reviewer returned nothing (disabled, no llm, no verdict):
			// say so, otherwise the row looks like a silent failure.
			if (handedOver === false && verdict === undefined && row.aiSkip === undefined) row.aiSkip = 'ai-off';
			if (aiNote !== undefined) {
				row.aiRisk = aiNote.risk;
				// Only a real verdict carries an advice line. "reviewer reply was not a
				// verdict" and friends are diagnostics (aiSource says which), not something
				// a human should read as the AI's opinion.
				if ((aiNote.source === 'ai' || aiNote.source === 'cache') && typeof aiNote.reason === 'string' && aiNote.reason !== '') row.aiReason = aiNote.reason.slice(0, 160);
			if (aiNote.source !== 'ai' && aiNote.source !== 'cache') row.aiError = String(aiNote.reason || aiNote.source || 'error').slice(0, 200);
			}
			// The card is already on screen: push the advice into it the moment it exists.
			activeStore?.announce?.({ kind: 'pending' });
			if (verdict !== undefined && verdict.decision === 'allow' && humanOutcome === undefined) {
				outcome = 'allowed-once';
				decidedBy = 'ai';
				counters.ai += 1;
			} else {
				// Handover already asked the human: reuse that answer instead of asking twice.
				// The human options are on screen from here on: the panel is opening above the
				// composer, so the dock's waiting card must hand the row to the floating one.
				// No reviewer verdict means the human decides. Always — this is not a setting: a call
				// nobody judged must not be answered "unavailable" on the caller's behalf, and no
				// configuration should be able to make the panel silently drop an approval.
				if (humanOutcome === undefined) row.humanAsked = true;
				const chainOutcome = humanOutcome !== undefined ? humanOutcome : await ask();
				const elapsed = Date.now() - started;
				outcome = typeof chainOutcome === 'string' ? chainOutcome : 'unavailable';
				if (outcome === 'unavailable' || outcome === 'cancelled') decidedBy = 'fallback';
				else decidedBy = elapsed < HUMAN_MIN_MS ? 'external' : 'human';
				counters[decidedBy] += 1;
			}
			// Only a human approval teaches memory: AI and memory passes must never
			// compound into a rule nobody ever agreed to.
			// B layer: an unknown tool becomes "known" the first time a human approves it, so the
			// *next* call may go to the reviewer. One approval is the human's own answer to "may the
			// AI look at this tool?" — per tool, never per operation. A row the L1 coarse layer
			// (D) blocked is excluded: letting that approval unlock AI would defeat D entirely.
			if (decidedBy === 'human' && outcome === 'allowed-once' && store !== undefined && coarse === undefined
				&& isUnjudgedTool(toolName, toolsPolicyOf(settings))) {
				const listed = Array.isArray(settings?.aiTools) ? settings.aiTools : [];
				if (listed.indexOf(toolName) < 0) {
					await store.writeSettings({ aiTools: listed.concat([toolName]) }).catch(() => undefined);
				}
			}
			// `softRisk` is a relaxed delete: it reached the reviewer, but it must never be *learned*.
			// Without this check the promise the panel prints ("记忆和文件级自动放行都不适用") was false
			// — the count went up on every approval and the fourth call passed silently (found
			// 2026-12-02 by the pipeline test that now covers exactly this shape).
			if (decidedBy === 'human' && outcome === 'allowed-once' && hardRisk === undefined && softRisk === false
				&& fp !== undefined && settings?.memoryEnabled === true && store !== undefined) {
				const bumped = await store.memoryBump({
					sessionId,
					fingerprint: fp,
					toolName,
					summary: evidence.argsSummary ?? '',
					callId,
					material: fpInfo?.material,
					filePath: filePath === '' ? undefined : filePath,
					fpMode: fpInfo?.mode,
					droppedKeys: fpInfo?.droppedKeys,
				}).catch(() => undefined);
				// The count travels with the row so the panel can show "记忆 2/3 次" on a
				// human approval without a second request per row.
				if (bumped !== undefined && Number.isFinite(Number(bumped.count))) memoryCount = Number(bumped.count);
			}
		}
	} catch (error) {
		// A throwing layer must not become "no answer". The rule at the top of this file is
		// that this plugin only decides when it means to — so a failure hands the call on.
		// Answering 'unavailable' here handed it to nobody at all (audit 2026-11-18), and
		// `ask()` cannot ask twice: it returns the promise the handover already started.
		row.note = 'chain-threw: ' + (error instanceof Error ? error.message : String(error)).slice(0, 120);
		let rescue;
		try {
			rescue = await ask();
		} catch (nested) {
			// The chain itself is what threw; there is nothing left to hand on to.
			rescue = 'unavailable';
		}
		const text = typeof rescue === 'string' ? rescue : 'unavailable';
		outcome = text === '' ? 'unavailable' : text;
		if (outcome === 'unavailable' || outcome === 'cancelled') {
			decidedBy = 'fallback';
			// Why nobody decided. `unavailable` covers two very different stories — the chain threw,
			// or there was nobody in it to answer — and the chip showed the same word for both. The
			// catch above already writes `chain-threw: ...` into `note`, so that is the evidence.
			row.fallbackCause = typeof row.note === 'string' && row.note.startsWith('chain-threw:') ? 'threw' : 'unanswered';
		}
		else decidedBy = Date.now() - started < HUMAN_MIN_MS ? 'external' : 'human';
		counters[decidedBy] += 1;
	} finally {
		pending.delete(id);
		activeStore?.announce?.({ kind: 'pending' });
	}

	const finished = {
		id,
		ts: started,
		sessionId,
		toolName,
		outcome,
		decidedBy,
		decisionMs: Date.now() - started,
		// A relaxed delete is not a hard risk, yet its row reports risk = high: the caller was told
		// high when the request came in, and the panel prints that number. Reading `hardRisk` alone
		// wrote 'unknown' into the ledger, so the same row said "high" on screen and "unknown" in
		// the export (found 2026-12-02 by the live run_code probe).
		riskLevel: hardRisk === undefined && softRisk === false ? 'unknown' : 'high',
	};
	// Written onto `pending` while the decision was being made, so the row can be judged
	// before it finishes. `finished` is assembled separately and used to DROP them: the ledger
	// showed `decidedBy: rule` with an empty `ruleRef`, so the audit trail could not name the
	// rule that allowed the call.
	if (row.scriptHit !== undefined) finished.scriptHit = row.scriptHit;
	// The digest as the reviewer received it, so the prompt page can show the request that was
	// actually sent. Without it the page showed a request missing the whole script block, which
	// read as "the model decided on the command line alone" when it had not (2026-12-04).
	//
	// Capped: a digest can run to a few hundred characters and the ledger keeps every row.
	if (row.scriptDigest !== undefined && row.scriptDigest !== '') finished.scriptDigest = String(row.scriptDigest).slice(0, SCRIPT_DIGEST_MAX_CHARS);
	if (row.runsScript === true) finished.runsScript = true;
	if (row.ruleRef !== undefined) finished.ruleRef = row.ruleRef;
	if (row.ruleAction !== undefined) finished.ruleAction = row.ruleAction;
	if (row.reason !== undefined) finished.reason = row.reason;
	if (callId !== undefined) finished.callId = callId;
	// The lane this decision was resolved against (memory/human rows included): the
	// panel decides what to show, the row just records the fact.
	//
	// `routeModel` is that fact. `aiModel` is a different one — the lane that actually produced
	// a verdict — and it is written below from `aiNote.model`, so a row the reviewer never saw
	// carries no model at all.
	//
	// 1.0.59 also copied routeModel into aiModel here, to stop failed reviews bucketing as
	// "(unknown)" on the stats page. That patch was the second half of a two-part fix and was
	// not needed: store.js already falls back to routeModel when aiModel is absent (same commit).
	// What it did add was a lie — `decidedBy: rule` and `memory` rows started carrying a model
	// name, and the panel reads aiModel as "this is who judged it" (removed 2026-12-02).
	if (lane !== undefined && typeof lane.provider === 'string' && typeof lane.model === 'string') {
		finished.routeModel = lane.provider + '/' + lane.model;
	}
	// A relaxed delete has no `hardRisk` (it is reviewable), yet its row must still name the class
	// that caught it — the panel prints "删除类" from this field, and `deleteRelaxed` only says why
	// it was reviewable. Without this branch every relaxed row recorded the relaxation but not the
	// reason, so the ledger could not answer "what kind of call was this" (found 2026-12-02).
	if (hardRisk !== undefined) finished.riskRule = hardRisk.rule;
	else if (softRisk === true && deleteRelaxed !== undefined) finished.riskRule = deleteRelaxed.rule;
	// Who asked, and what that made the row eligible for. Without these two fields the
	// ledger cannot answer "why did the AI never look at this?", which is exactly the
	// question a human asks when the pass history looks silent.
	finished.agentKind = agentKind;
	finished.tier = tier;
	// Did any layer actually know this tool? The panel offers "send this tool to the reviewer"
	// only where that question is true, so the fact has to travel with the row.
	finished.unknownTool = isUnjudgedTool(toolName, toolsPolicyOf(settings)) === true;
	// The one case that silently costs a review: the tool was AI-eligible but the
	// requester kind clamped it to a human decision.
	// Only when the agent policy is what actually stopped it. An unread script demotes the tier
	// after clamping, so the old test blamed the requester kind for a decision the script reader
	// made — the ledger said "the agent policy clamped this" about a call the policy never saw.
	if (baseTier === 'ai' && tier !== 'ai' && clampByAgent(baseTier, agentKind, settings?.agentPolicy) !== 'ai') finished.clampedBy = 'agent:' + agentKind;
	if (evidence.argsSummary !== undefined) finished.argsSummary = evidence.argsSummary;
	if (evidence.argsTruncated === true) finished.argsTruncated = true;
	// The whole command, not just its summary: the panel shows every line of what was
	// approved, and a tooltip that only repeats the reason is useless for one.
	if (argsText !== '') {
		finished.argsText = argsText.length > ARGS_TEXT_MAX ? argsText.slice(0, ARGS_TEXT_MAX) : argsText;
		if (argsText.length > ARGS_TEXT_MAX) finished.argsTextTruncated = true;
	}
	if (filePath !== '') finished.filePath = filePath;
	// The threshold this decision was actually judged against: raising the setting later
	// must not rewrite what an already-recorded row says about itself.
	finished.threshold = Math.max(1, Number(settings?.threshold) || 3);
	// The operation as the host wrote it, without the escalation prefix or the sentence it
	// appends to every escalated call: the panel is for this call, not for the tool class.
	// A rule-decided row keeps the rule's own wording: that is the answer to "why was this
	// allowed", and overwriting it with the caller's sentence left the row explaining the call
	// instead of the decision. The caller's text is still in `argsSummary` and `argsText`.
	if (finished.ruleRef === undefined) {
		if (escalation.operation !== '') finished.reason = escalation.operation.slice(0, 240);
		else if (typeof request?.reason === 'string') finished.reason = request.reason.slice(0, 240);
	}
	if (escalation.mode !== '') finished.reqMode = escalation.mode;
	// Kept in the ledger: "this row reached the AI only because the path was exempt".
	if (hardRiskExempt !== undefined) finished.hardRiskExempt = hardRiskExempt.rule;
	// Same idea for the one relaxed delete shape: the row still carries risk = high, and this
	// field is what lets the panel say *why* a delete was reviewable instead of human-only.
	if (deleteRelaxed !== undefined) finished.deleteRelaxed = deleteRelaxed.relaxed;
	// What the reviewer was told, and how much of it had to be masked first. A row with a large
	// redaction count is a row where the session's own text was the reason it could not be judged.
	if (ctxGiven.text !== '') {
		finished.ctxChars = ctxGiven.text.length;
		if (ctxGiven.redactions > 0) finished.ctxRedactions = ctxGiven.redactions;
	}
	if (envGiven !== '') finished.envChars = envGiven.length;
	// Which workspace this row was decided in. The rules panel needs it to address the right
	// file, and it is cheaper to record once per row than to re-derive from events later.
	const rowCwd = workingDirectoryOf(events);
	if (rowCwd !== '') finished.cwd = rowCwd.slice(0, 400);
	if (memoryCount !== undefined) finished.memoryCount = memoryCount;
	// Visible merge evidence: the panel says "同类合并" only when a knob was cut.
	if (fpInfo !== undefined && fpInfo.mode === 'normalized') {
		finished.fpMode = 'normalized';
		if (Array.isArray(fpInfo.droppedKeys) && fpInfo.droppedKeys.length > 0) finished.droppedKeys = fpInfo.droppedKeys.slice(0, 12);
	}
	if (row.fallbackCause !== undefined) finished.fallbackCause = row.fallbackCause;
	if (row.note !== undefined) finished.note = row.note;
	// AI facts travel with whatever the row carries at settle time. The aiNote branch below
	// only fires when the reviewer answered *before* the human; on the handover path it never
	// does, so keying off aiNote alone silently dropped aiSource from the ledger.
	// `scriptUnread` rides along with the label that names it: without the payload the ledger
	// says "a script was unread" and cannot say which file or why, which is the one thing the
	// human opening the row needs. `humanAsked` records that the options were on screen — it is
	// pending-only state, so once the row settles nothing else can prove the human was asked,
	// and the floating card's seating rule is unauditable without it.
	for (const key of ['aiSource', 'aiSkip', 'aiReason', 'aiRisk', 'aiLate', 'aiUsage', 'aiError', 'scriptUnread', 'humanAsked']) {
		if (row[key] !== undefined) finished[key] = row[key];
	}
	if (aiNote !== undefined) {
		// A relaxed delete keeps reporting high whatever the reviewer said (or failed to say): the
		// number the panel shows is a property of the call, not of the verdict, and a failed review
		// falls back to 'unknown' — which downgraded a deletion to "unspecified" in the export.
		if (softRisk !== true) finished.riskLevel = aiNote.risk;
		finished.aiSource = aiNote.source;
		// Which lane judged it: a pinned reviewer can differ from the session's own lane.
		if (typeof aiNote.model === 'string' && aiNote.model !== '') finished.aiModel = aiNote.model;
		// A cached verdict is the same verdict, so it carries the same reason; dropping it
		// left every cache-served escalation with nothing to show under "AI 打回理由".
		if ((aiNote.source === 'ai' || aiNote.source === 'cache') && typeof aiNote.reason === 'string' && aiNote.reason !== '') finished.aiReason = aiNote.reason;
		if (aiNote.usage !== undefined) finished.aiUsage = aiNote.usage;
		// How long the reviewer itself took. decisionMs covers the whole wait (AI + handover +
		// human), so it cannot answer "is this lane slow?" on its own.
		const reviewerMs = Number(aiNote.ms);
		if (Number.isFinite(reviewerMs) && reviewerMs >= 0) finished.aiMs = Math.round(reviewerMs);
	}
	if (store !== undefined) await store.record(finished).catch(() => undefined);

	// The panel's "+N −N" should be the same number its diff page shows. Computing
	// it here costs one snapshot read per written row; the row then carries it, so a
	// list render never touches the disk again.
	if (store !== undefined && callId !== undefined && filePath !== '' && typeof activeSnapshot === 'object' && activeSnapshot !== null) {
		void diffStatsFor(activeSnapshot, sessionId, callId).then(function (stats) {
			if (stats === undefined) return undefined;
			return store.record({ id, sessionId, callId, fileDelta: stats }).catch(() => undefined);
		}).catch(() => undefined);
	}

	return outcome;
}

/** The package version, read once. The probe names it so a log says which code produced it. */
function readVersion() {
	try {
		return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0');
	} catch (error) {
		return '0';
	}
}

export function apply(ctx, rawConfig = {}) {
	const debugHeaders = rawConfig?.debugHeaders === true;
	if (rawConfig?.log === true) console.log('review-hub: mounting ' + VERSION);
	if (debugHeaders === true) console.log('review-hub: header probe forced ON by config → http-probe.log');
	const root = typeof rawConfig?.root === 'string' ? rawConfig.root : undefined;
	const store = createStore({ root });
	const snapshot = createSnapshot({ root });
	activeStore = store;
	activeSnapshot = snapshot;
	// Kept as a promise: settings load asynchronously, and reading them before this
	// resolves returns the defaults (see the retention sweep below).
	const loaded = store.ensureLoaded().catch(() => undefined);
	ruleTexts = createRuleTexts(join(store.root, 'rule-texts.json'));
	// Write the starter files once, before any approval can ask for them. Unconditional: the
	// file is the switch, so it has to exist before the switch can mean anything — and a blank
	// page is a worse teacher than a working example. Both are no-ops when a file is present.
	void loaded.then(function () {
		return Promise.all([
			ensureGlobalRuleFile(store.root, builtinRules()),
			ensureExampleRuleFile(store.root),
		]);
	}).catch(function (error) {
		// Still not fatal — a read-only storage must not stop the plugin. But silence is what made
		// the first version of this look like "the feature does not work".
		console.log('review-hub: rule starter files not written: ' + String(error && error.message ? error.message : error));
	});

	// The write-ahead snapshot rides the tool waterfall — the only place the
	// before-content still exists. It observes and never decides: every branch must
	// return `next()`, or a capture would start blocking tool calls.
	ctx.effect(() => {
		const listener = (exec, next) => {
			try {
				// The only place the tool's own definition is in hand: the approval request
				// carries arguments and a reason, never the description.
				rememberTool(exec);
				snapshot.capture(exec);
				// An observation, not a decision: every branch below still returns next().
				noteIfAsking(exec);
			} catch {
				// A capture failure means "no diff for this row", never a blocked tool.
			}
			// `tools/pre-execute` is (exec, next) — two arguments — and its default decision is
			// `{ kind: 'allow' }`. Returning next()'s value is what keeps that default intact.
			return next();
		};
		try {
			return ctx.on('tools/pre-execute', listener, { prepend: true });
		} catch (error) {
			console.warn('review-hub: pre-execute hook unavailable: ' + (error instanceof Error ? error.message : String(error)));
			return () => {};
		}
	}, 'review-hub: snapshots');

	// A question is over when its tool call returns. `tools/post-execute` is feature-detected:
	// a host without it simply keeps the question until its own `limit` expires, which is the
	// behaviour we had before this hook existed.
	ctx.effect(() => {
		// The waterfall for `tools/post-execute` passes THREE arguments — (exec, result, next) —
		// not two. Declaring it as (exec, next) made `next` the *result object*, so the guard
		// below saw a non-function and returned `undefined`; a waterfall listener that returns
		// undefined replaces the decision object with nothing, and the pipeline then reads
		// `.additionalContexts` off it. That is the 2026-11-26 profile-wide crash, reproduced by
		// contract rather than by timing (see dsh-tools/lib/pipeline.js:669).
		//
		// Rule for every hook in this file: call `next()` and RETURN ITS VALUE. Never return a
		// hand-built object, and never return nothing — the default is `{ kind: 'accept' }` and
		// only `next()` knows what the layers below decided.
		const listener = async (exec, result, next) => {
			try {
				noteAskSettled(exec);
			} catch {
				/* never a reason to fail a tool call */
			}
			return next();
		};
		try {
			return ctx.on('tools/post-execute', listener, { prepend: true });
		} catch (error) {
			console.warn('review-hub: post-execute hook unavailable: ' + (error instanceof Error ? error.message : String(error)));
			return () => {};
		}
	}, 'review-hub: ask settlement');

	ctx.inject(['agents'], (scoped) => {
		agentsService = scoped?.agents;
	});
	// Optional: the session service carries each session's own header, and the header records the
	// workspace. Injected rather than read off `ctx`, because an undeclared service read throws —
	// and a host without it must degrade to "workspace unknown", not fail to mount.
	ctx.inject(['sessions'], (scoped) => {
		sessionsService = scoped?.sessions;
	});

	ctx.inject(['llm'], (scoped) => {
		llmService = scoped?.llm;
	});
	// `ctx.llm` is feature-detected: a host without it simply never reviews.
	// `llm` is an optional service: inject it instead of reading `ctx.llm`
	// (an undeclared service read throws, which would silently disable the AI layer).
	llmAccessor = () => {
		try {
			return ctx.llm;
		} catch {
			return undefined;
		}
	};
	// One sweep per process: snapshots are the one place a plugin keeps file contents,
	// so they must not accumulate silently. It waits for `loaded` on purpose — settings
	// load asynchronously, so reading the retention at mount time always returned the
	// default and the setting never took effect (audit 2026-11-18).
	void loaded
		.then(() => snapshot.sweepRetention(store.settingsSnapshot().snapshotRetentionDays))
		.catch(() => 0);
	activeReviewer = createReviewer({
		getLlm,
		getSettings: () => store.settingsSnapshot(),
		// Verdicts outlive the process: this host restarts often, and every restart
		// would otherwise re-buy the same first batch of reviews.
		cachePath: join(store.root, 'ai-cache.json'),
		// Names-only shape of each llm chunk, so "does the host hand us usage / prompt-cache
		// counters?" is answered by evidence instead of a guess. Gated by the same forensics
		// switch as the HTTP probe, and values are never recorded.
		// The counterpart for replies: when a verdict is thrown away, record what actually came
		// back (finish reason + the head of the text) so the next test does not have to guess.
		// The probe should name the code that actually ran; a literal here went stale within
		// one release and made every later log ambiguous.
		version: readVersion(),
		noteAnswer: (info) => {
			if (store.settingsSnapshot().debugReview !== true) return;
			// Redacted here rather than at each call site: a debug log is the file people forget to
			// turn off, so every field written now and later has to pass through the same rules.
			void appendFile(join(store.root, 'review-probe.log'), redactText(JSON.stringify({ at: Date.now(), kind: 'answer', ...info })) + '\n').catch(() => undefined);
		},
		noteShape: (kind, keys) => {
			if (store.settingsSnapshot().debugReview !== true) return;
			void appendFile(join(store.root, 'review-probe.log'), JSON.stringify({ at: Date.now(), kind, keys }) + '\n').catch(() => undefined);
		},
	});

	ctx.effect(() => {
		answererRegistered = true;
		return ctx.on('approval/request', answerer, { prepend: true });
	}, 'review-hub: answerer');

	ctx.effect(() => () => {
		answererRegistered = false;
		pending.clear();
		if (activeStore === store) activeStore = undefined;
		if (activeSnapshot === snapshot) activeSnapshot = undefined;
		activeReviewer = undefined;
		agentsService = undefined;
		llmService = undefined;
		llmAccessor = undefined;
		llmProviderIds = [];
		llmProviderIdsAt = 0;
	}, 'review-hub: teardown');

	const resolveAgent = (sessionId) => {
		try {
			const agents = agentsService;
			if (agents === null || agents === void 0) return undefined;
			if (typeof agents.get === 'function') return agents.get(sessionId);
			if (typeof agents.find === 'function') return agents.find(sessionId);
		} catch {
			/* an unresolvable agent is a UI state, not a failure */
		}
		return undefined;
	};

	const catalog = createCatalog({
		getLlm,
		observed: observedReviewRoutes,
		// The requesting session's own lane; a session we cannot resolve has none.
		currentOf: (sessionId) => latestRoute(resolveAgent(sessionId)?.session),
	});

	ctx.inject(['webServer'], (scoped) => {
		const offs = registerRoutes(scoped?.webServer, {
			store,
			snapshot,
			agentFor: resolveAgent,
			/** A human label for "another session": the aggregate row names it. */
			titleFor: (sessionId) => titleOfSession(resolveAgent(sessionId)),
			/** The workspace of a session: the host's header first, the ledger only as a fallback. */
			workspaceOf: (sessionId) => workspaceOfSession(sessionId),
			/** Rule texts referenced by these rows: an export carries its own evidence. */
			ruleTexts: async (rows) => (ruleTexts === undefined ? {} : ruleTexts.pickup((rows ?? []).map((row) => row?.ruleRef).filter((ref) => typeof ref === 'string' && ref !== ''))),
			version: VERSION,
			settings: () => store.settingsSnapshot(),
			pendingView: () => [...pending.values()],
		// The window closes the SSE stream while it is hidden, so a question that only ever
		// existed as a frame reached nobody at the one moment a toast is wanted.
		asksView: () => asksNow(),
			// Opt-in hardening: reject requests that carry neither Origin nor Sec-Fetch-Site.
			// Off by default — the desktop shell sends neither, so this would brick the panel.
			strictOrigin: rawConfig?.strictOrigin === true,
			// Header forensics for the write fence: while on, every request's header *names*
			// (plus cookie names) go to <root>/http-probe.log. Nothing secret is recorded.
			// Live predicate, not a mount-time flag: the switch lives in the panel, so it has
			// to take effect without a restart.
			probeFile: join(store.root, 'http-probe.log'),
		// The replay panel rebuilds the prompt, and the brief is one of its lines: the registry
		// is in-memory (fed by the pre-execute hook), so it has to come from here.
		toolBrief: (name) => toolBriefFor(name),
			debugHeaders: () => debugHeaders === true || store.settingsSnapshot().debugHeaders === true,
			// The fence itself is data: name the cookie/header the panel sends and curl does
			// not. Both empty = off, which is exactly today's behaviour.
			proof: {
				cookie: typeof rawConfig?.writeProofCookie === 'string' ? rawConfig.writeProofCookie : '',
				header: typeof rawConfig?.writeProofHeader === 'string' ? rawConfig.writeProofHeader : '',
			},
			// The host's real catalog, aggregated and cached by ./catalog.js: the menu
			// offers every model the host can actually run, not only the lanes seen so far.
			modelCatalog: (session, opts) => catalog.snapshot({ session, refresh: opts?.refresh === true }),
			answererState: () => ({
				registered: answererRegistered,
				counters: { ...counters },
				reviewer: activeReviewer === undefined ? undefined : activeReviewer.stats(),
			}),
		});
		routeCount = offs.length;
		for (const off of offs) ctx.effect(() => off, 'review-hub: route');
	});
}

/** Test surface. */
export const __internals = {
	answerer,
	pending,
	counters,
	storeOf: () => activeStore,
	snapshotOf: () => activeSnapshot,
	routeCount: () => routeCount,
};

/**
 * The hub's HTTP face. Read-only except for settings, memory removal and the
 * gated session clear — the panel never writes files or session events.
 */
import { appendFile, readFile } from 'node:fs/promises';
import { toCsv, toJson, fileName } from './export.js';
import { builtinRules } from './builtinRules.js';
import { disableWorkspaceRules, enableWorkspaceRules, readRuleFile, ruleFileFor, workspaceKeyOf } from './ruleFiles.js';
import { parseRules } from './rules.js';
import { redactText } from './evidence.js';
import { DEFAULTS_VERSION, DEFAULT_SETTINGS } from './store.js';
import { statSync, readFileSync } from 'node:fs';
import { SCRIPT_MAX_BYTES } from './script.js';
import { isSecretLike } from './policy.js';
import { computeDiff } from './diff.js';
import { splitRoute } from './store.js';
import { replayOf, systemPromptFor } from './review.js';

export const ROUTE_PREFIX = '/api/review-hub';
export const ROUTES = Object.freeze({
	workspaceRules: ROUTE_PREFIX + '/workspace-rules',
	health: ROUTE_PREFIX + '/health',
	entries: ROUTE_PREFIX + '/entries',
	stats: ROUTE_PREFIX + '/stats',
	pending: ROUTE_PREFIX + '/pending',
	memory: ROUTE_PREFIX + '/memory',
	config: ROUTE_PREFIX + '/config',
	clear: ROUTE_PREFIX + '/clear',
	diff: ROUTE_PREFIX + '/diff',
	script: ROUTE_PREFIX + '/script',
	revert: ROUTE_PREFIX + '/revert',
	export: ROUTE_PREFIX + '/export',
	models: ROUTE_PREFIX + '/models',
	files: ROUTE_PREFIX + '/files',
	stream: ROUTE_PREFIX + '/stream',
	probe: ROUTE_PREFIX + '/probe',
	prompt: ROUTE_PREFIX + '/prompt',
});

const CONFIG_FIELDS = [
	'sessionLocal', 'rulesEnabled', 'deleteRelaxEnabled', 'scriptDigestEnabled', 'codeColorEnabled', 'codeColorSingleOff', 'scriptViewerEnabled', 'aiEnabled', 'aiEnabledLocal', 'memoryEnabled', 'composerHint', 'pendingCard', 'toastEnabled',
	'threshold', 'humanFirstMs', 'reviewTimeoutMs', 'aiBudgetPerTurn', 'aiBreakerFails',
	'aiCacheTtlMs', 'aiReasonChars', 'reviewerLocale', 'panelLocale', 'promptAppend', 'aiToolBrief', 'aiContextEnabled', 'aiEnvEnabled', 'aiNotifyHandover', 'notifyAiAsk', 'aiContextTurns', 'aiContextTokens', 'aiContextLocal', 'aiToolBriefLocal', 'aiEnvLocal', 'strictVerdict', 'reviewerModel', 'reviewerModelLocal', 'clearEnabled', 'maxEntriesPerSession', 'pollMs',
	'exportScope', 'agentPolicy', 'hintMs', 'fpIgnoreJustification', 'autoExpandDescription', 'hideKnobs', 'translateActions', 'snapshotRetentionDays', 'fileAutoPass', 'fileFingerprint', 'aiTools', 'aiToolsDeny', 'credentialExemptPaths', 'aiAdviceCard', 'dangerCard', 'debugHeaders', 'debugReview',
];

function isLoopback(host) {
	if (typeof host !== 'string' || host === '') return false;
	const hostname = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : host.split(':')[0];
	return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * Does the request carry the proof we settled on after the header probe?
 *
 * The rule is data, not code: the probe log tells us which signal the panel sends
 * and curl does not, and `writeProofCookie` / `writeProofHeader` name it. Both
 * empty (the default) means "no proof required" — the gate is off.
 */
export function carriesProof(req, proof) {
	if (proof === undefined || proof === null) return true;
	const cookieName = typeof proof.cookie === 'string' ? proof.cookie : '';
	const headerName = typeof proof.header === 'string' ? proof.header : '';
	if (cookieName === '' && headerName === '') return true;
	const headers = req?.headers ?? {};
	if (cookieName !== '') {
		const cookie = headers.cookie;
		if (typeof cookie !== 'string') return false;
		// Prefix match on purpose: the host mints its cookie as `dsh-auth-<random>`, and
		// that suffix changes with every host start, so an exact name would only work
		// until the next restart. The probe log is what showed this (2026-11-09).
		const hit = cookie.split(';').some((part) => {
			const name = part.split('=')[0].trim();
			return name !== '' && name.startsWith(cookieName);
		});
		if (hit === false) return false;
	}
	if (headerName !== '' && headers[headerName.toLowerCase()] === undefined) return false;
	return true;
}

/** Browser-only fence: loopback host, same-origin Origin, and a browser-set fetch context. */
export function isTrusted(req, options = {}) {
	const host = req?.headers?.host;
	if (isLoopback(host) === false) return false;
	// The proof is checked *before* Origin, not after. Origin is a header any local client
	// can type, and the deployed build answered 200 to
	// `curl -H 'Origin: http://127.0.0.1:<port>' -d '{}' /config` while the same call
	// without it got 403 — so the proof the fence was built around could be skipped with
	// one flag (measured 2026-11-18). The panel carries the cookie on every request; that
	// measurement is what the proof was chosen from in the first place.
	if (options.mode === 'write' && carriesProof(req, options.proof) === false) return false;
	const origin = req?.headers?.origin ?? req?.headers?.referer;
	if (origin !== undefined) {
		try {
			const parsed = new URL(origin);
			if (parsed.protocol === 'dsh-app:') return true;
			return parsed.host === host;
		} catch {
			return false;
		}
	}
	// No Origin at all. EventSource never sends one, so this case has to stay open by
	// default — the desktop shell turned out to send neither Origin nor Sec-Fetch-*, and
	// gating on those bricked the panel (verified on the real host, 2026-11-09).
	//
	// The stricter rule is therefore opt-in: `strictOrigin` accepts only a browser fetch
	// context (Sec-Fetch-Site) and rejects bare clients like curl / PowerShell.
	if (options.strictOrigin === true) {
		const site = req?.headers?.['sec-fetch-site'];
		return site === 'same-origin' || site === 'same-site' || site === 'none';
	}
	// Reads stay open on purpose: EventSource sends neither Origin nor the proof, and a
	// GET from this surface only ever returns JSON the browser will not execute. Writes
	// were already settled above.
	return true;
}

function sendJson(res, code, body) {
	res.statusCode = code;
	res.setHeader('content-type', 'application/json; charset=utf-8');
	res.setHeader('cache-control', 'no-store');
	res.end(JSON.stringify(body));
}

function sendText(res, code, body, headers = {}) {
	res.statusCode = code;
	for (const [key, value] of Object.entries(headers)) res.setHeader(key, value);
	res.end(body);
}

const PROBE_MAX_LINES = 400;

/**
 * Header forensics for the HTTP fence. Records header *names* (plus the cookie names
 * and the fetch-context values, which are what a fence would key on) — never values.
 * Bounded and fire-and-forget: a probe must not be able to break or fill a request.
 */
export function createProbe(file) {
	let written = 0;
	let full = false;
	function note(req, extra = {}) {
		if (full === true) return;
		try {
			const headers = req?.headers ?? {};
			const cookie = typeof headers.cookie === 'string' ? headers.cookie : '';
			if (written === 0) {
				void appendFile(file, '# review-hub http probe — header names and cookie names only\n').catch(() => undefined);
			}
			written += 1;
			if (written > PROBE_MAX_LINES) {
				full = true;
				void appendFile(file, '# probe stopped (line cap reached)\n').catch(() => undefined);
				return;
			}
			const line = JSON.stringify({
				at: Date.now(),
				source: extra.source ?? 'http',
				method: req?.method ?? 'GET',
				url: String(req?.url ?? ''),
				mode: extra.mode,
				headerNames: Object.keys(headers).sort(),
				cookieNames: cookie === '' ? [] : cookie.split(';').map((part) => part.split('=')[0].trim()).filter((name) => name !== ''),
				origin: headers.origin ?? null,
				referer: headers.referer ?? null,
				secFetchSite: headers['sec-fetch-site'] ?? null,
				secFetchMode: headers['sec-fetch-mode'] ?? null,
				userAgent: headers['user-agent'] ?? null,
				report: extra.report,
			});
			// Names only, but a referer is a full URL and one can carry `?token=…`: redact the line.
			void appendFile(file, redactText(line) + '\n').catch(() => undefined);
		} catch {
			// Forensics is never allowed to be a failure mode of the API.
		}
	}
	return { note, file };
}

/** No settings payload is anywhere near this: the cap exists so a POST cannot buffer the
 * host's memory. Answer 413 instead of throwing a 500 nobody can act on. */
const BODY_MAX_BYTES = 64 * 1024;

async function readBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		if (size > BODY_MAX_BYTES) {
			const error = new Error('request body too large');
			error.code = 'too-large';
			throw error;
		}
		chunks.push(Buffer.from(chunk));
	}
	const text = Buffer.concat(chunks).toString('utf8');
	if (text.trim() === '') return {};
	return JSON.parse(text);
}

/**
 * The content to diff against, or the reason there is none.
 *
 * The write-ahead snapshot recorded what *this* call wrote (derived from the tool
 * arguments). The file on disk may have moved on since — a later approval rewrote
 * it — so disk is only the fallback, and `drifted` reports that the two disagree.
 */
async function readAfter(entry) {
	const recorded = typeof entry.afterHint === 'string' ? entry.afterHint : undefined;
	let disk;
	try {
		disk = await readFile(entry.path, 'utf8');
	} catch {
		disk = undefined;
	}
	if (recorded !== undefined) return { text: recorded, drifted: disk !== recorded };
	if (disk !== undefined) return { text: disk, drifted: false };
	return { reason: 'no-after' };
}

async function lookupEntry(snapshot, sessionId, callId) {
	if (snapshot === void 0 || snapshot === null) return undefined;
	try {
		return await snapshot.lookup(sessionId, callId);
	} catch {
		return undefined;
	}
}

/**
 * The real diff stats of one recorded call, or undefined when there is nothing to
 * compare. Exported because the answerer stores these on the row once, instead of
 * every panel render paying two file reads per row.
 * @returns {Promise<{add:number, del:number} | undefined>}
 */
export async function diffStatsFor(snapshot, sessionId, callId) {
	if (typeof sessionId !== 'string' || sessionId === '' || typeof callId !== 'string' || callId === '') return undefined;
	const entry = await lookupEntry(snapshot, sessionId, callId);
	if (entry === undefined || entry.tooLarge === true) return undefined;
	const after = await readAfter(entry);
	if (typeof after.text !== 'string') return undefined;
	const result = computeDiff(typeof entry.before === 'string' ? entry.before : null, after.text);
	if (result.binary === true || result.tooLarge === true) return undefined;
	const stats = result.stats === null || result.stats === undefined ? {} : result.stats;
	return { add: Number(stats.add) || 0, del: Number(stats.del) || 0 };
}

/** Attach `hasSnapshot` to every row; a snapshot failure only hides the flag. */
async function withSnapshotFlags(snapshot, rows) {
	if (snapshot === void 0 || snapshot === null) return rows;
	try {
		if (typeof snapshot.warm === 'function') await snapshot.warm(rows.map((row) => row.sessionId));
		return rows.map((row) => {
			let hasSnapshot = false;
			try {
				hasSnapshot = snapshot.has(row.sessionId, row.callId) === true;
			} catch {
				hasSnapshot = false;
			}
			return { ...row, hasSnapshot };
		});
	} catch {
		return rows.map((row) => ({ ...row, hasSnapshot: false }));
	}
}

/**
 * The user message a revert delivers. `createUserMessage` lives in the host LLM
 * package, so the import is lazy and optional — but the fallback MUST carry an id:
 * a message event without one makes the whole session log unloadable, which is
 * exactly how the previous bridge wiped a session out of the sidebar.
 */
let messageFactory;
let messageFactoryProbed = false;

async function buildUserMessage(text) {
	if (messageFactoryProbed !== true) {
		messageFactoryProbed = true;
		try {
			const mod = await import('@deepseek-ai/dsh-llm/message');
			messageFactory = typeof mod?.createUserMessage === 'function' ? mod.createUserMessage : null;
		} catch {
			messageFactory = null;
		}
	}
	const params = { content: [{ type: 'text', text }], source: { kind: 'user-approval' } };
	if (typeof messageFactory === 'function') {
		try {
			return messageFactory(params);
		} catch {
			/* fall through to the plain shape */
		}
	}
	return { id: crypto.randomUUID(), role: 'user', ...params };
}

/** What the agent is told to do; it writes the file, this plugin never does. */
export function revertInstruction(entry, snapshotPath, callId) {
	const path = entry?.path ?? '';
	const restore = typeof entry?.before === 'string'
		? '把该文件的内容整体改回快照条目里的 before 字段（即改动前的原文）。'
		: '改动前该文件不存在，请把它删除。';
	return [
		'请依据写前快照，把下面这个文件恢复到本次改动之前的状态，并用工具真正写回磁盘（不要只在回答里贴内容）。',
		'文件路径：' + path,
		'快照文件：' + snapshotPath,
		'快照条目：entries[' + JSON.stringify(String(callId)) + ']',
		restore,
		'除该文件外不要改动其它文件。',
	].join('\n');
}

function project(settings) {
	const out = {};
	for (const field of CONFIG_FIELDS) out[field] = settings?.[field];
	return out;
}

/**
 * Patch keys this build has no home for. `clampSettings` rebuilds from a whitelist, so an
 * unknown key is dropped without a word — and a client newer than the server then looks like
 * "I set it, it saved, nothing happened". Naming them is what turns that into a message.
 */
export function ignoredFields(patch) {
	const body = patch === null || typeof patch !== 'object' || Array.isArray(patch) ? {} : patch;
	return Object.keys(body).filter((key) => CONFIG_FIELDS.includes(key) === false).slice(0, 20);
}

/**
 * The lane the *next* approval in this session would use, for the panel's
 * "实际会用哪条" line.
 *
 * Same order as `routeOf()` in ./src/index.js — the session's own pin (key presence
 * decides, and `''` never falls back to the global pin) -> the global pin -> this
 * session's own lane. `routeOf` needs the request, so this resolver reads the
 * session lane from the catalog instead; the two MUST stay in step. The cut itself
 * is shared with `splitRoute()` (./store.js), so only the order is duplicated here.
 */
function nextRouteOf(settings, session, providers, sessionLane) {
	const local = settings?.reviewerModelLocal;
	const key = typeof session === 'string' ? session : '';
	let pinned = '';
	if (local !== null && typeof local === 'object' && Object.prototype.hasOwnProperty.call(local, key)) {
		pinned = typeof local[key] === 'string' ? local[key] : '';
	} else {
		pinned = typeof settings?.reviewerModel === 'string' ? settings.reviewerModel : '';
	}
	const cut = splitRoute(pinned, providers.map((provider) => provider.id));
	return cut === undefined ? sessionLane : cut;
}

/**
 * The /models contract, applied to whatever the catalog produced: every field is
 * always present with its empty value, so the panel never has to guess a shape.
 * `models` is the observed-lane alias it has always been; `next` is the lane the
 * next approval would use (the session pin included) and `current` stays the lane
 * the session's last real request ran on.
 */
function modelView(catalog, settings, session) {
	const providers = [];
	for (const provider of Array.isArray(catalog?.providers) ? catalog.providers : []) {
		const id = typeof provider?.id === 'string' ? provider.id : '';
		if (id === '') continue;
		const name = typeof provider?.name === 'string' && provider.name !== '' ? provider.name : id;
		const models = [];
		for (const model of Array.isArray(provider?.models) ? provider.models : []) {
			const modelId = typeof model?.id === 'string' ? model.id : '';
			if (modelId === '') continue;
			models.push({ id: modelId, name: typeof model?.name === 'string' && model.name !== '' ? model.name : modelId });
		}
		providers.push({ id, name, models });
	}
	const observed = (Array.isArray(catalog?.observed) ? catalog.observed : []).filter((lane) => typeof lane === 'string' && lane !== '');
	const errors = (Array.isArray(catalog?.errors) ? catalog.errors : []).map((error) => ({
		provider: typeof error?.provider === 'string' ? error.provider : '',
		code: typeof error?.code === 'string' ? error.code : '',
	}));
	const current = typeof catalog?.current?.provider === 'string' && catalog.current.provider !== ''
		&& typeof catalog?.current?.model === 'string' && catalog.current.model !== ''
		? { provider: catalog.current.provider, model: catalog.current.model }
		: null;
	const fetchedAt = Number.isFinite(Number(catalog?.fetchedAt)) && Number(catalog.fetchedAt) > 0 ? Number(catalog.fetchedAt) : 0;
	return { providers, observed, models: observed, current, errors, fetchedAt, next: nextRouteOf(settings, session, providers, current) };
}

/**
 * @param {object} deps - store, pendingView(), answererState(), version.
 * @returns {Array<{kind:'exact', path:string, handler:Function}>}
 */
/**
 * The script a row is about, for the sidebar viewer.
 *
 * Two shapes, decided by size, and the difference is stated rather than hidden:
 *
 *   < 64 KB   read from disk now. Cheap, and a script that small is usually unchanged.
 *   >= 64 KB  read from disk now too, but flagged `stale` — the caller says it is the file as it
 *             is *now*, not as it was judged.
 *
 * Neither branch copies the file at approval time. That was considered and rejected: a copy per
 * approval is a temporary file per approval, and a crash leaves it behind with nobody to delete
 * it. What the ledger keeps is the digest and the hit line, which is what the decision was made
 * on; the viewer answers a different question ("what does this file contain") and answers it
 * honestly as of now.
 */
function scriptContentOf(row) {
	const hit = row !== null && typeof row === 'object' && row.scriptHit !== null && typeof row.scriptHit === 'object' ? row.scriptHit : null;
	// The absolute path when the row has one: that is what was actually read at approval time. The
	// name alone would have to be resolved against a directory the row may not record at all.
	let file = hit !== null && typeof hit.path === 'string' && hit.path !== '' ? hit.path : (hit !== null && typeof hit.file === 'string' ? hit.file : '');
	let line = hit !== null && Number(hit.line) > 0 ? Number(hit.line) : null;
	if (file === '') {
		// No hit: take the first script named in the digest, so the viewer opens for a clean script
		// too. The digest's header is `script contents (name, N lines, X KB):`.
		const digest = typeof row?.scriptDigest === 'string' ? row.scriptDigest : '';
		const named = /script contents \(([^,]+),/.exec(digest);
		if (named === null) return { ok: false, reason: 'no-script' };
		file = named[1].trim();
	}
	// The ledger stores the name, not the path: the approval ran in a directory the row does not
	// record. Resolving it now would be a guess, and a guess here opens the wrong file.
	if (/[\\/]/.test(file) === false) {
		// A finished row records the directory as `cwd`; `workspace` was the name the reader looked
		// for, and nothing ever wrote it. Every row without an absolute `scriptHit.path` — 20 of the
		// 28 script rows in the real ledger — therefore answered `no-path` and opened nothing.
		const where = typeof row?.workspace === 'string' && row.workspace !== '' ? row.workspace
			: (typeof row?.cwd === 'string' ? row.cwd : '');
		if (where === '') return { ok: false, reason: 'no-path' };
		file = where.replace(/[\\/]+$/, '') + (where.indexOf('\\') >= 0 ? '\\' : '/') + file;
	}
	if (isSecretLike(file) === true) return { ok: false, reason: 'secret-path' };
	let text = '';
	let bytes = 0;
	try {
		const info = statSync(file);
		if (info.isFile() !== true) return { ok: false, reason: 'not-a-file' };
		if (info.size > SCRIPT_MAX_BYTES) return { ok: false, reason: 'too-large' };
		bytes = info.size;
		text = readFileSync(file, 'utf8');
		if (text.indexOf('\u0000') >= 0) return { ok: false, reason: 'binary' };
	} catch (error) {
		const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'error';
		return { ok: false, reason: code === 'ENOENT' ? 'missing' : 'unreadable' };
	}
	const lines = text.split('\n');
	// The line the hit pointed at, but only when it still looks like the hit: the file may have
	// moved under the approval, and a scroll to the wrong line is worse than no scroll.
	let at = line;
	if (at !== null && hit !== null && typeof hit.text === 'string' && hit.text.trim() !== '') {
		const want = hit.text.trim();
		const same = at <= lines.length && lines[at - 1].trim() === want;
		if (same === false) {
			const found = lines.findIndex((l) => l.trim() === want);
			at = found >= 0 ? found + 1 : null;
		}
	}
	return { ok: true, file, line: at, stale: true, truncated: false, bytes, text };
}
export function createRoutes(deps) {
	const store = deps.store;
	const probe = typeof deps.probeFile === 'string' && deps.probeFile !== '' ? createProbe(deps.probeFile) : undefined;
	// The probe is a setting now, so it can be flipped from the panel without a restart:
	// the log file only grows while it is on, and turning it off leaves the old log as-is.
	const probeOn = () => (typeof deps.debugHeaders === 'function' ? deps.debugHeaders() === true : deps.debugHeaders === true);
	const settings = () => (typeof deps.settings === 'function' ? deps.settings() : {});
	const pendingView = typeof deps.pendingView === 'function' ? deps.pendingView : () => [];
	const asksView = typeof deps.asksView === 'function' ? deps.asksView : () => [];

	/**
	 * Other sessions' waiting requests, aggregated: counts only, never content.
	 *
	 * One definition for both channels. The polling path is the only one that works while the
	 * window is hidden, so if it answered with a different shape the cards would change their
	 * appearance depending on which channel happened to deliver last (2026-11-25).
	 */
	const othersFor = (session) => {
		const bySession = new Map();
		for (const row of pendingView()) {
			if (row.sessionId === session) continue;
			const entry = bySession.get(row.sessionId) ?? {
				sessionId: row.sessionId,
				title: typeof deps.titleFor === 'function' ? deps.titleFor(row.sessionId) : '',
				count: 0,
				// "Waiting" and "waiting for you" are not the same state: the reviewer may still
				// be thinking, or the AI may yet pass it by itself. Only `humanAsked` means the
				// human options are on screen somewhere else.
				needHuman: 0,
				oldest: 0,
			};
			entry.count += 1;
			if (row.humanAsked === true) entry.needHuman += 1;
			const started = Number(row.startedAt) || 0;
			if (started > 0 && (entry.oldest === 0 || started < entry.oldest)) entry.oldest = started;
			bySession.set(row.sessionId, entry);
		}
		return [...bySession.values()];
	};

	const guard = (handler, methods) => async (req, res) => {
		try {
			const method = req?.method ?? 'GET';
			// The fence keys on the verb, not the route: /memory and /config are both
			// readable and writable, so "this route is a GET route" would let their POST
			// halves through.
			const mode = method === 'GET' || method === 'HEAD' ? 'read' : 'write';
			if (probeOn() === true) probe?.note(req, { mode });
			if (isTrusted(req, { strictOrigin: deps.strictOrigin === true, mode, proof: deps.proof }) === false) {
				probe?.note(req, { mode, denied: 'fence' });
				sendJson(res, 403, { error: 'forbidden' });
				return;
			}
			if (methods.includes(req?.method ?? 'GET') === false) {
				sendJson(res, 405, { error: 'method not allowed' });
				return;
			}
			await handler(req, res);
		} catch (error) {
			if (res.writableEnded !== true) {
				const tooLarge = error !== null && typeof error === 'object' && error.code === 'too-large';
				sendJson(res, tooLarge === true ? 413 : 500, { error: tooLarge === true ? 'too-large' : 'internal' });
			}
		}
	};

	const urlOf = (req) => new URL(req?.url ?? '/', 'http://localhost');

	const routes = [
		{
			kind: 'exact',
			path: ROUTES.health,
			handler: guard(async (_req, res) => {
				sendJson(res, 200, {
					ok: true,
					version: deps.version ?? '',
					answerer: deps.answererState?.() ?? {},
					pending: pendingView().length,
					store: await store.health(),
					settings: project(settings()),
					// The single source of truth for every default. The client used to keep its own copy
					// for "restore default" and the changed-dot, and it drifted: it still said
					// maxEntriesPerSession 2000 and humanFirstMs 8000 after both changed server-side, so
					// "restore default" restored values that were never the default (2026-12-05).
					defaults: { ...DEFAULT_SETTINGS },
					defaultsVersion: DEFAULTS_VERSION,
				});
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.entries,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const session = url.searchParams.get('session') ?? undefined;
				const since = Number(url.searchParams.get('since'));
				const limit = Number(url.searchParams.get('limit'));
				const result = await store.query({ session, since: Number.isFinite(since) ? since : 0, limit: Number.isFinite(limit) ? limit : undefined });
				sendJson(res, 200, { ...result, entries: await withSnapshotFlags(deps.snapshot, result.entries) });
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.stats,
			handler: guard(async (req, res) => {
				const params = urlOf(req).searchParams;
				// ?all=1 is the tally across every session the ledger remembers (dropped sessions
				// included); the settings card asks for it once, so the poll path stays unchanged.
				if (params.get('all') === '1') {
					sendJson(res, 200, { all: await store.tallyAll() });
					return;
				}
				const tally = await store.stats({ session: params.get('session') ?? undefined });
				// The lane breakdown rides along so the panel can show "which reviewer
				// allowed what" without a second request. Row-derived numbers win: they cover
				// every call this session ever made, while the live counters start again with
				// each host boot. Live still contributes what rows cannot know (cache size,
				// breaker state, whether the model takes maxTokens).
				const live = deps.answererState?.()?.reviewer;
				sendJson(res, 200, { ...tally, reviewer: live === undefined ? tally.reviewer : { ...live, ...tally.reviewer } });
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.models,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const session = url.searchParams.get('session') ?? undefined;
				const refresh = url.searchParams.get('refresh') === '1';
				// A broken or absent catalog is a UI state, never a transport failure: the
				// panel shows "no catalog" instead of a network error.
				let catalog;
				try {
					catalog = typeof deps.modelCatalog === 'function' ? await deps.modelCatalog(session, { refresh }) : undefined;
				} catch {
					catalog = undefined;
				}
				// `catalog.current` is the session's *chat* lane (its last request header),
				// which exists even before this session ever asked for an approval. The
				// panel's "上次审批" line must come from the ledger instead, so it is empty
				// until something was actually approved.
				let lastApproval = null;
				if (typeof session === 'string' && session !== '') {
					try {
						const rows = await store.query({ session, limit: 50 });
						for (const row of rows.entries) {
							if (typeof row.routeModel === 'string' && row.routeModel !== '') {
								lastApproval = row.routeModel;
								break;
							}
						}
					} catch {
						lastApproval = null;
					}
				}
				sendJson(res, 200, { ...modelView(catalog, settings(), session), lastApproval });
			}, ['GET', 'HEAD']),
		},
		{
			// Server-sent events: a row reaches the page the moment it is written instead
			// of on the next poll. The host's gzip middleware skips text/event-stream,
			// and nothing in the webserver times a response out.
			kind: 'exact',
			path: ROUTES.stream,
			handler: guard(async (req, res) => {
				const session = urlOf(req).searchParams.get('session') ?? '';
				if (session === '') {
					sendJson(res, 200, { ok: false, reason: 'bad-request' });
					return;
				}
				res.writeHead(200, {
					'content-type': 'text/event-stream; charset=utf-8',
					'cache-control': 'no-cache, no-transform',
					connection: 'keep-alive',
					'x-accel-buffering': 'no',
				});
				// Honor backpressure: a client that stops reading must not grow the
				// host's buffer without bound. Heartbeats are the first thing dropped.
				let writable = true;
				res.on('drain', () => { writable = true; });
				const write = (chunk) => {
					if (writable !== true) return false;
					try {
						writable = res.write(chunk);
					} catch {
						writable = false;
					}
					return writable;
				};
				const frame = (event, payload) => write('event: ' + event + '\ndata: ' + JSON.stringify(payload) + '\n\n');
				const pendingFor = () => pendingView().filter((row) => row.sessionId === session);
				// The AI stopping to ask is not an approval, so it rides its own frame: the panel
				// keeps the two apart (one is a task, one is a question) and an approval-shaped
				// row here would put a question into the ledger.
				const frameAsk = (event) => {
					const askSid = typeof event.sessionId === 'string' ? event.sessionId : '';
					frame('ask', {
						sessionId: askSid,
						// The card speaks for another session, so it has to name it: this is the same
						// title the other-session card already shows.
						title: askSid !== '' && typeof deps.titleFor === 'function' ? deps.titleFor(askSid) : '',
						question: typeof event.question === 'string' ? event.question : '',
						// The call's own bound, when it states one; 0 means "panel default".
						limit: Number(event.limit) || 0,
						at: Number(event.at) || Date.now(),
					});
				};
				/** Other sessions' waiting requests, aggregated: counts only, never content. */
				const pendingOthers = () => othersFor(session);
				write('retry: 3000\n\n');
				frame('ready', { session });
				frame('pending', { pending: pendingFor(), others: pendingOthers() });
				// Bursts land as ONE frame: a batch of approvals used to mean one frame
				// each, and one render each. Rows are serialized once here, then shared.
				let entryQueue = [];
				let pendingQueued = false;
				let flushTimer = null;
				const flush = () => {
					flushTimer = null;
					if (entryQueue.length > 0) {
						const rows = entryQueue;
						entryQueue = [];
						write('event: entries\ndata: {"rows":[' + rows.join(',') + ']}\n\n');
					}
					if (pendingQueued === true) {
						pendingQueued = false;
						frame('pending', { pending: pendingFor(), others: pendingOthers() });
					}
				};
				const queueFlush = () => {
					if (flushTimer !== null) return;
					flushTimer = setTimeout(flush, 120);
					if (typeof flushTimer?.unref === 'function') flushTimer.unref();
				};
				const unsubscribe = typeof store.subscribe === 'function'
					? store.subscribe((event) => {
						if (event?.kind === 'ask') {
							frameAsk(event);
							return;
						}
						// Answered / cancelled / failed: the question is over either way, and the
						// panel needs to hear it to drop the card without waiting for a poll.
						if (event?.kind === 'ask-done') {
							frame('ask-done', {
								sessionId: typeof event.sessionId === 'string' ? event.sessionId : '',
								at: Number(event.at) || Date.now(),
							});
							return;
						}
						if (event?.kind === 'pending') {
							pendingQueued = true;
							queueFlush();
							return;
						}
						if (event?.kind !== 'entry' || event.row === undefined) return;
						const row = event.row;
						if (row.sessionId === session) {
							entryQueue.push(JSON.stringify(row));
							queueFlush();
							return;
						}
						// Another session: only what the aggregate row needs, never its content.
						frame('other', {
							sessionId: row.sessionId,
							id: row.id,
							ts: row.ts,
							decidedBy: row.decidedBy,
							outcome: row.outcome,
							toolName: row.toolName,
							title: typeof deps.titleFor === 'function' ? deps.titleFor(row.sessionId) : '',
						});
					})
					: () => {};
				const beat = setInterval(() => write(': ping\n\n'), 30000);
				if (typeof beat?.unref === 'function') beat.unref();
				const close = () => {
					clearInterval(beat);
					if (flushTimer !== null) clearTimeout(flushTimer);
					unsubscribe();
					try {
						res.end();
					} catch {
						/* already finished */
					}
				};
				req.on('close', close);
				req.on('error', close);
			}, ['GET']),
		},
		{
			kind: 'exact',
			path: ROUTES.pending,
			handler: guard(async (req, res) => {
				const session = urlOf(req).searchParams.get('session') ?? '';
				const list = pendingView().filter((row) => session === '' || row.sessionId === session);
				// Every live question, not just this session's: the card speaks for other sessions,
				// and the poller has no stream to learn from while the window is hidden.
				const asks = asksView().map((entry) => ({
					sessionId: entry.sessionId,
					question: entry.question,
					limit: entry.limit,
					at: entry.at,
					title: typeof deps.titleFor === 'function' ? deps.titleFor(entry.sessionId) : '',
				}));
				// `others` rides along for the same reason `asks` does: while the window is hidden the
				// stream is closed, and the poll is the only thing keeping other-session cards honest.
				sendJson(res, 200, { pending: list, others: othersFor(session), asks: asks });
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.memory,
			handler: guard(async (req, res) => {
				const current = settings();
				if (req.method !== 'POST') {
					const session = urlOf(req).searchParams.get('session') ?? undefined;
					sendJson(res, 200, { threshold: current.threshold, entries: await store.memoryRows(session) });
					return;
				}
				const body = await readBody(req);
				const session = typeof body?.session === 'string' && body.session !== '' ? body.session : '';
				if (session === '') {
					sendJson(res, 400, { error: 'session required' });
					return;
				}
				if (body?.op === 'clear') {
					const removed = await store.memoryClear(session);
					sendJson(res, 200, { ok: true, removed, threshold: current.threshold, entries: await store.memoryRows(session) });
					return;
				}
				if (body?.op === 'remove' && typeof body?.fingerprint === 'string') {
					const removed = await store.memoryRemove(session, body.fingerprint);
					sendJson(res, 200, { ok: true, removed, threshold: current.threshold, entries: await store.memoryRows(session) });
					return;
				}
				sendJson(res, 400, { error: 'bad op' });
			}, ['GET', 'HEAD', 'POST']),
		},
		{
			// Files this session has approved calls for, plus whether each one may auto-pass.
			kind: 'exact',
			path: ROUTES.files,
			handler: guard(async (req, res) => {
				const session = urlOf(req).searchParams.get('session') ?? '';
				if (session === '') {
					sendJson(res, 200, { files: [] });
					return;
				}
				const current = settings();
				const armed = current.fileAutoPass !== null && typeof current.fileAutoPass === 'object' ? current.fileAutoPass : {};
				const rows = await store.fileCounts(session);
				sendJson(res, 200, {
					threshold: Number(current.threshold) || 3,
					files: rows.map((row) => ({
						path: row.path,
						count: row.count,
						auto: armed[session + '\u0000' + row.path] === true,
					})),
				});
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.config,
			handler: guard(async (req, res) => {
				if (req.method !== 'POST') {
					sendJson(res, 200, project(settings()));
					return;
				}
				const body = await readBody(req);
				const ignored = ignoredFields(body);
				const written = await store.writeSettings(body);
				sendJson(res, 200, ignored.length === 0 ? project(written) : Object.assign(project(written), { ignored }));
			}, ['GET', 'HEAD', 'POST']),
		},
		{
			// The per-workspace rule switch. The FILE is the state: it exists, the workspace has its
			// own rules. That is why there is no boolean to keep in sync with it — and why turning it
			// off deletes the file rather than remembering "off" somewhere else.
			kind: 'exact',
			path: ROUTES.workspaceRules,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				// `session` is what the panel actually knows. The host's own header answers immediately;
				// a session whose header the host will not give falls back to its newest ledger row.
				const sessionId = url.searchParams.get('session') ?? '';
				const workspace = url.searchParams.get('workspace') || (typeof deps.workspaceOf === 'function' ? deps.workspaceOf(sessionId) : '');
				const key = workspaceKeyOf(workspace);
				if (key === '') {
					sendJson(res, 200, {
						ok: false,
						reason: sessionId === '' ? 'no-session-id' : 'workspace-unknown',
						// Reported so "service missing" and "id not passed" can be told apart without a debugger.
						hasSessionService: typeof deps.workspaceOf === 'function',
					});
					return;
				}
				const path = ruleFileFor(store.root, key, true);
				const builtins = builtinRules();
				if (req.method !== 'POST') {
					const text = await readRuleFile(path);
					const parsed = text === '' ? { rules: [] } : parseRules(text);
					sendJson(res, 200, {
						ok: true,
						enabled: text !== '',
						path: path,
						// Sent back so the panel can show the real path instead of what it guessed.
						workspace: workspace,
						rules: parsed.error === undefined ? parsed.rules.length : 0,
						error: parsed.error ?? '',
					});
					return;
				}
				const body = await readBody(req);
				if (body?.enable === true) {
					const outcome = await enableWorkspaceRules(path, builtins, workspace);
					sendJson(res, 200, { ok: true, enabled: true, created: outcome.created });
					return;
				}
				if (body?.enable === false) {
					const outcome = await disableWorkspaceRules(path, builtins, workspace);
					sendJson(res, 200, { ok: true, enabled: !outcome.removed, removed: outcome.removed, kept: outcome.kept });
					return;
				}
				sendJson(res, 400, { ok: false, reason: 'bad-request' });
			}, ['GET', 'HEAD', 'POST']),
		},
		{
			// "Why did it decide that?" — the message the reviewer actually received, rebuilt from
			// the row. Read-only: it never re-runs a review and never touches a session event.
			kind: 'exact',
			path: ROUTES.prompt,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const session = url.searchParams.get('session') ?? '';
				const id = url.searchParams.get('id') ?? '';
				if (session === '' || id === '') {
					sendJson(res, 200, { ok: false, reason: 'bad-request' });
					return;
				}
				const rows = (await store.query({ session, limit: 5000 })).entries;
				const row = rows.find((item) => String(item.id) === id);
				if (row === undefined) {
					sendJson(res, 200, { ok: false, reason: 'no-row' });
					return;
				}
				const current = settings();
				const brief = typeof deps.toolBrief === 'function' ? deps.toolBrief(row.toolName) : '';
				const replay = replayOf(row, {
					brief,
					// Stated plainly in the panel: the system block is today's, not the one in force
					// that day — prompt settings are not recorded per row. The *blocks* are decided by
					// the row, which does record what the request carried.
					system: systemPromptFor({
						reasonChars: current.aiReasonChars,
						locale: current.reviewerLocale === '' ? current.panelLocale : current.reviewerLocale,
						append: current.promptAppend,
						sandbox: row.reqMode,
						env: Number(row.envChars) > 0,
						context: Number(row.ctxChars) > 0,
					}),
				});
				sendJson(res, 200, {
					ok: true,
					// `aiModel` is the lane that produced a verdict and is absent on a failed review; this
					// view is "which lane was this prompt sent to", which routeModel answers exactly. The
					// fallback belongs here and not in the ledger: a stored aiModel means "a judge", and
					// copying the route into it is what put a model name on rule-decided rows (2026-12-02).
					row: { id: row.id, ts: row.ts, toolName: row.toolName, aiModel: row.aiModel ?? row.routeModel ?? '', decidedBy: row.decidedBy, outcome: row.outcome },
					system: replay.system,
					user: replay.user,
					missing: replay.missing,
				});
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.script,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const session = url.searchParams.get('session') ?? '';
				const id = url.searchParams.get('id') ?? '';
				if (session === '' || id === '') {
					sendJson(res, 200, { ok: false, reason: 'bad-request' });
					return;
				}
				const rows = (await store.query({ session, limit: 5000 })).entries;
				// The ledger is written when the request is *finished*, but the button lives on the
				// card that is asking right now. Looking only in the ledger answered "no-row" for
				// every pending approval — which is the one moment the human is actually looking at
				// the card. Both seats are searched; the pending row wins because it is the live one.
				const waiting = pendingView().find((item) => String(item.id) === id
					&& (typeof item.sessionId !== 'string' || item.sessionId === session));
				// A pending row carries no workspace: that field is written on the finished row (`cwd`).
				// Without one, a bare script name has nothing to resolve against and the viewer answers
				// `no-path` on the very card that shows the icon.
				let base = waiting;
				if (base !== undefined && base.workspace === undefined && typeof deps.workspaceOf === 'function') {
					base = Object.assign({}, base, { workspace: String(deps.workspaceOf(session) || base.cwd || '') });
				}
				const row = base ?? rows.find((item) => String(item.id) === id);
				if (row === undefined) {
					sendJson(res, 200, { ok: false, reason: 'no-row' });
					return;
				}
				const found = scriptContentOf(row);
				if (found.ok !== true) {
					sendJson(res, 200, { ok: false, reason: found.reason });
					return;
				}
				sendJson(res, 200, {
					ok: true,
					file: found.file,
					// The line that tripped L0, so the panel can scroll to it. Null when nothing did.
					line: found.line,
					// `live` means the text was read from disk just now: the file may have changed since
					// the approval, and the panel says so rather than pretending this is what was judged.
					stale: found.stale,
					truncated: found.truncated,
					text: found.text,
				});
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.clear,
			handler: guard(async (req, res) => {
				// Hiding the button is not the gate: the route refuses while the switch is off.
				if (settings().clearEnabled !== true) {
					sendJson(res, 403, { error: 'clear disabled' });
					return;
				}
				const body = await readBody(req);
				const session = typeof body?.session === 'string' && body.session !== '' ? body.session : '';
				if (session === '') {
					// Session scope only: this plugin never wipes another session's history.
					sendJson(res, 400, { error: 'session required' });
					return;
				}
				sendJson(res, 200, await store.clear({ session }));
			}, ['POST']),
		},
		{
			kind: 'exact',
			path: ROUTES.diff,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const session = url.searchParams.get('session') ?? '';
				const callId = url.searchParams.get('callId') ?? '';
				if (session === '' || callId === '') {
					// A shape error is the panel's bug, not a transport failure: answer 200 so
					// the client renders its "no diff" state instead of a network error.
					sendJson(res, 200, { ok: false, reason: 'bad-request' });
					return;
				}
				const entry = await lookupEntry(deps.snapshot, session, callId);
				if (entry === undefined) {
					sendJson(res, 200, { ok: false, reason: 'no-snapshot' });
					return;
				}
				if (entry.tooLarge === true) {
					sendJson(res, 200, { ok: false, reason: 'too-large' });
					return;
				}
				const after = await readAfter(entry);
				if (typeof after.text !== 'string') {
					sendJson(res, 200, { ok: false, reason: after.reason });
					return;
				}
				const result = computeDiff(typeof entry.before === 'string' ? entry.before : null, after.text);
				if (result.binary === true) {
					sendJson(res, 200, { ok: false, reason: 'binary' });
					return;
				}
				if (result.tooLarge === true) {
					sendJson(res, 200, { ok: false, reason: 'too-large' });
					return;
				}
				sendJson(res, 200, { ok: true, path: entry.path, stats: result.stats, hunks: result.hunks, drifted: after.drifted === true });
			}, ['GET', 'HEAD']),
		},
		{
			kind: 'exact',
			path: ROUTES.revert,
			handler: guard(async (req, res) => {
				const body = await readBody(req);
				const session = typeof body?.session === 'string' ? body.session : '';
				const callId = typeof body?.callId === 'string' ? body.callId : '';
				if (session === '' || callId === '') {
					sendJson(res, 200, { ok: false, reason: 'bad-request' });
					return;
				}
				const snapshot = deps.snapshot;
				const entry = await lookupEntry(snapshot, session, callId);
				if (entry === undefined) {
					sendJson(res, 200, { ok: false, reason: 'no-snapshot' });
					return;
				}
				const snapshotPath = typeof snapshot?.snapshotPath === 'function' ? snapshot.snapshotPath(session) : '';
				let delivered = false;
				try {
					const agentFor = deps.agentFor;
					if (typeof agentFor === 'function') {
						const agent = agentFor(session);
						if (agent !== null && agent !== void 0 && typeof agent.inject === 'function') {
							await agent.inject(await buildUserMessage(revertInstruction(entry, snapshotPath, callId)));
							delivered = true;
						}
					}
				} catch {
					// Delivery failed: the panel shows the same state as an absent agent.
					delivered = false;
				}
				sendJson(res, 200, delivered ? { ok: true, delivered: 'message' } : { ok: false, reason: 'no-agent' });
			}, ['POST']),
		},
		{
			kind: 'exact',
			path: ROUTES.export,
			handler: guard(async (req, res) => {
				const url = urlOf(req);
				const format = url.searchParams.get('format') === 'json' ? 'json' : 'csv';
				const scope = url.searchParams.get('scope') === 'all' ? 'all' : 'session';
				const session = url.searchParams.get('session') ?? '';
				if (scope === 'session' && session === '') {
					sendJson(res, 400, { error: 'session required' });
					return;
				}
				if (scope === 'all' && settings().exportScope !== 'all') {
					sendJson(res, 403, { error: 'export scope locked to session' });
					return;
				}
				const rows = (await store.query({ session: scope === 'all' ? undefined : session, limit: 5000 })).entries;
				const sessionTitle = scope === 'session' && typeof deps.titleFor === 'function' ? deps.titleFor(session) : '';
				const name = fileName(scope, format, sessionTitle);
				// The rule texts this export references travel with it: an archive that says
				// `ruleRef: 9ff351ebf431` and nothing else cannot be re-read a year later.
				const ruleTexts = typeof deps.ruleTexts === 'function' ? await deps.ruleTexts(rows).catch(() => ({})) : undefined;
				const body = format === 'json' ? toJson(rows, { ruleTexts }) : toCsv(rows);
				sendText(res, 200, body, {
					'content-type': format === 'json' ? 'application/json; charset=utf-8' : 'text/csv; charset=utf-8',
					// A CJK title cannot travel in a latin1 header: keep an ASCII fallback and
					// carry the real name in the RFC 5987 form the client decodes.
					'content-disposition': 'attachment; filename="' + name.replace(/[^\x20-\x7e]+/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(name),
					'cache-control': 'no-store',
				});
			}, ['GET', 'HEAD']),
		},
	];

	if (probe !== undefined) {
		routes.push({
			kind: 'exact',
			path: ROUTES.probe,
			handler: guard(async (req, res) => {
				if (req.method !== 'POST') {
					sendJson(res, 405, { error: 'method not allowed' });
					return;
				}
				let report;
				try {
					report = await readBody(req);
				} catch {
					report = undefined;
				}
				if (probeOn() === true) probe.note({ method: 'POST', url: ROUTES.probe, headers: {} }, { source: 'client', report: clipReport(report) });
				sendJson(res, 200, { ok: true });
			}, ['POST']),
		});
	}

	return routes;
}

/** The panel's self-report is untrusted input: keep only the handful of fields we read. */
function clipReport(report) {
	if (report === null || typeof report !== 'object') return null;
	const names = (value, cap) => (Array.isArray(value) ? value.filter((item) => typeof item === 'string').slice(0, cap) : []);
	return {
		origin: typeof report.origin === 'string' ? report.origin.slice(0, 120) : null,
		cookieNames: names(report.cookieNames, 20),
		globals: names(report.globals, 20),
	};
}

export function registerRoutes(server, deps) {
	if (server === null || typeof server !== 'object' || typeof server.register !== 'function') return [];
	const offs = [];
	for (const route of createRoutes(deps)) {
		try {
			const off = server.register(route);
			if (typeof off === 'function') offs.push(off);
		} catch (error) {
			console.warn('review-hub: route failed ' + route.path + ': ' + (error instanceof Error ? error.message : String(error)));
		}
	}
	return offs;
}

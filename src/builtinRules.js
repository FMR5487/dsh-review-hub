/**
 * Rules this plugin ships with.
 *
 * Every entry here answers one question: does this call CHANGE anything? A rule that answers
 * "no" is safe to allow without a human, because the worst it can do is fail. A rule that
 * answers "yes" — or that cannot answer — is not in this file at all.
 *
 * Three things are deliberately absent:
 *
 *   - Anything that changes the host: install/remove/set on packages, writing files, running
 *     commands. Those are what the approval chain is for.
 *   - `tool_activate`: it widens which tools the session may call. A capability change is a
 *     decision, not a read, even though the tool itself only takes a name.
 *   - `list_agents` is here, but `job_kill` is not: one lists, the other terminates.
 *
 * `reason` is a locale key, not a sentence: builtin wording has to follow the panel's language,
 * and a Chinese string baked into code would be shown verbatim to an English panel.
 * `id` is what the ledger records (`builtin:<id>:<hash>`) — renaming one splits the history,
 * which is correct: old rows keep pointing at the rule they were decided by.
 */
export const BUILTIN_RULES = Object.freeze([
	// ── 只读：列出 / 读取 / 搜索 ───────────────────────────────
	rule('listPlugins', ['plugin_manager'], { action: ['list_plugins'] }, 'readOnlyPluginList'),
	rule('listBundles', ['plugin_manager'], { action: ['list_bundles'] }, 'readOnlyBundleList'),
	rule('readFiles', ['ops_read_files', 'read'], {}, 'readOnlyFiles'),
	rule('inspectFile', ['ops_inspect_local_file'], {}, 'readOnlyInspect'),
	rule('searchContent', ['ops_grep', 'grep'], {}, 'readOnlySearch'),
	rule('listFiles', ['ops_glob', 'glob'], {}, 'readOnlyGlob'),
	// ── 只读：任务与后台 ───────────────────────────────────────
	rule('listJobs', ['job_list'], {}, 'readOnlyJobList'),
	// `job_output` reads a background job's output. Reading is not stopping: the job keeps
	// running, and its output is text the session was going to see anyway.
	rule('jobOutput', ['job_output'], {}, 'readOnlyJobOutput'),
	rule('statusReport', ['ops_status'], {}, 'readOnlyStatus'),
	// ── 只读：智能体与模型 ─────────────────────────────────────
	rule('listAgents', ['list_agents'], {}, 'readOnlyAgentList'),
	rule('listModels', ['list_subagent_models'], {}, 'readOnlyModelList'),
	// `get_goal` reads the current goal. `update_goal` is not here: same noun, opposite verb.
	rule('getGoal', ['get_goal'], {}, 'readOnlyGoal'),
	// ── 只读：网络查询 ─────────────────────────────────────────
	// These send a query out, so they are not "harmless" in the information sense — but they
	// change nothing locally, cannot run what they return, and the alternative is a human
	// approving every search. The panel says which rule allowed it, so it stays accountable.
	rule('webSearch', ['web_search', 'read_page', 'web_fetch', 'x_search'], {}, 'readOnlyWeb'),
	// ── 记账：只写智能体自己的本子 ─────────────────────────────
	// todo_write and fact_register touch nothing but the session's own bookkeeping. They are
	// already `memory`-tier in the chain; a rule just says so in one place instead of relying
	// on a count having been reached.
	rule('todoWrite', ['todo_write'], {}, 'ownLedger'),
	rule('factRegister', ['fact_register'], {}, 'ownLedger'),
]);

/** One rule, frozen. Shorthand keeps the table above readable. */
function rule(id, tools, params, textId) {
	return Object.freeze({
		id,
		match: Object.freeze({
			tools: Object.freeze(tools),
			params: Object.freeze(params),
		}),
		action: 'allow',
		reason: 'builtin.' + textId,
	});
}

/** The shape `matchRule` expects: a plain object with array fields. */
export function asRule(spec) {
	return {
		tools: [...(spec?.match?.tools ?? [])],
		params: JSON.parse(JSON.stringify(spec?.match?.params ?? {})),
		action: String(spec?.action ?? ''),
		reason: String(spec?.reason ?? ''),
		builtinId: String(spec?.id ?? ''),
	};
}

/** Every builtin as a matched-shaped rule, ready to be considered alongside user rules. */
export function builtinRules() {
	return BUILTIN_RULES.map(asRule);
}

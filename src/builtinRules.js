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
/**
 * A rule's own words, for the file a human edits — in both languages.
 *
 * The panel keeps its own zh/en dictionary and picks by UI language, but a GENERATED FILE has no
 * UI language: whoever opens `rules.yml` reads whatever is written there. Two lines cost nothing
 * and neither reader is forced into the other's words.
 */
export const RULE_NOTES = Object.freeze({
	readOnlyPluginList: Object.freeze({ zh: "只读列出插件，不改变宿主状态", en: "read-only plugin listing; changes nothing on the host" }),
	readOnlyBundleList: Object.freeze({ zh: "只读列出插件包与来源，不改变宿主状态", en: "read-only listing of plugin bundles and their sources" }),
	readOnlyFiles: Object.freeze({ zh: "读取文件内容，不写入", en: "reads file contents; writes nothing" }),
	readOnlyInspect: Object.freeze({ zh: "按行查看文件，不写入", en: "inspects a file by line; writes nothing" }),
	readOnlySearch: Object.freeze({ zh: "在文件里搜索文本，不写入", en: "searches text inside files; writes nothing" }),
	readOnlyGlob: Object.freeze({ zh: "按名字列出文件，不写入", en: "lists files by name; writes nothing" }),
	readOnlyJobList: Object.freeze({ zh: "列出后台任务，不启动也不停止任何任务", en: "lists background jobs; starts and stops nothing" }),
	readOnlyJobOutput: Object.freeze({ zh: "读取后台任务的输出，任务本身继续运行", en: "reads a background job's output; the job keeps running" }),
	readOnlyStatus: Object.freeze({ zh: "读取运行状态，不改变任何东西", en: "reads runtime status; changes nothing" }),
	readOnlyAgentList: Object.freeze({ zh: "列出子智能体，不创建也不打断", en: "lists subagents; creates and interrupts none" }),
	readOnlyModelList: Object.freeze({ zh: "列出可用的模型线路，不改变配置", en: "lists available model routes; changes no configuration" }),
	readOnlyGoal: Object.freeze({ zh: "读取当前目标，不修改", en: "reads the current goal; does not modify it" }),
	ownLedger: Object.freeze({ zh: "只写智能体自己的记事本，不碰宿主", en: "writes only the agent's own notebook; never touches the host" }),
});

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
	// ── 网络查询：刻意不在表里 ─────────────────────────────────
	// `web_search`, `read_page`, `web_fetch`, `x_search` are the only read-shaped tools whose
	// CONTENT comes from a stranger. Every other rule here reads something this machine already
	// owns; these bring back text an attacker can write, and that text goes straight into the
	// session's context. They still reach the reviewer on its normal path — the reviewer sees the
	// call, not the page — but a person is the one who decides, because "which page" is a question
	// the ledger cannot answer after the fact.	// ── 记账类刻意不在表里 ─────────────────────────────────────
	// `todo_write` and `fact_register` are `memory`-tier: they never reach the approval seam at
	// all, so a rule for them can never fire. A rule that cannot fire is worse than no rule —
	// it reads like protection while doing nothing.
	//
	// The same test applies to anything added later: put it here only if `callTierOf` gives it
	// `ai` or `human`. `memory` and `default` never ask.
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
		// Readable wording for generated files; the panel uses its own dictionary instead.
		note: RULE_NOTES[textId] ?? { zh: textId, en: textId },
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
		note: spec?.note ?? undefined,
	};
}

/** Every builtin as a matched-shaped rule, ready to be considered alongside user rules. */
export function builtinRules() {
	return BUILTIN_RULES.map(asRule);
}

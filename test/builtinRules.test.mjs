import { assertEqual, assertTrue } from './helpers.mjs';
import { BUILTIN_RULES, builtinRules } from '../src/builtinRules.js';
import { matchRule } from '../src/rules.js';
import { callTierOf, toolsPolicyOf } from '../src/policy.js';

const rules = builtinRules();

export const cases = [
	{
		name: '内置规则：每一条都是完整可用的',
		fn() {
			const problems = [];
			for (const r of BUILTIN_RULES) {
				if (typeof r.id !== 'string' || r.id === '') problems.push('缺 id');
				const tools = r.match?.tools ?? [];
				if (tools.length === 0) problems.push(r.id + ' 没有工具');
				if (r.action !== 'allow') problems.push(r.id + ' 的动作不是 allow');
				if (String(r.reason ?? '').startsWith('builtin.') === false) problems.push(r.id + ' 的理由不是字典键');
			}
			assertEqual(problems.length, 0, problems.join('; '));
		},
	},
	{
		name: '内置规则：id 与匹配条件都不重复',
		fn() {
			const ids = BUILTIN_RULES.map((r) => r.id);
			assertEqual(new Set(ids).size, ids.length, 'id 重复: ' + ids.join(','));
			const seen = new Set();
			for (const r of BUILTIN_RULES) {
				const key = JSON.stringify([r.match.tools, r.match.params]);
				assertTrue(seen.has(key) === false, '重复的匹配条件: ' + key);
				seen.add(key);
			}
		},
	},
	{
		name: '内置规则：绝不包含会改变宿主的工具',
		fn() {
			const forbidden = ['write', 'edit', 'str_replace_editor', 'run_code', 'ops_bash', 'bash', 'pwsh', 'powerShell', 'win_bash', 'tool_activate', 'job_kill', 'update_goal', 'memory', 'skill_manage'];
			const hit = [];
			for (const r of BUILTIN_RULES) {
				for (const tool of r.match.tools) {
					if (forbidden.includes(tool) === true) hit.push(r.id + ' → ' + tool);
				}
			}
			assertEqual(hit.length, 0, '这些会改变宿主: ' + hit.join(', '));
			// plugin_manager is only ever allowed through a specific read action, never wholesale.
			const pm = BUILTIN_RULES.filter((r) => r.match.tools.includes('plugin_manager'));
			assertTrue(pm.length > 0, 'plugin_manager 应当有只读规则');
			for (const r of pm) {
				const actions = r.match.params?.action ?? [];
				assertTrue(actions.length > 0, r.id + ' 必须限定动作，不能整个工具放行');
				for (const action of actions) {
					assertTrue(/^(list|get|read|show|status|count|inspect|search)/.test(action), r.id + ' 的动作不像只读: ' + action);
				}
			}
		},
	},
	{
		name: '内置规则：命中只读调用，不命中写操作',
		fn() {
			const hit = (tool, args) => matchRule(rules, tool, JSON.stringify(args));
			assertEqual(hit('plugin_manager', { action: 'list_plugins' })?.builtinId, 'listPlugins');
			assertEqual(hit('plugin_manager', { action: 'list_bundles' })?.builtinId, 'listBundles');
			assertEqual(hit('plugin_manager', { action: 'install_bundle' }), undefined, '装包不能命中');
			assertEqual(hit('plugin_manager', { action: 'remove_bundle' }), undefined, '删包不能命中');
			assertEqual(hit('job_list', {})?.builtinId, 'listJobs');
			assertEqual(hit('job_kill', {}), undefined, '停任务不能命中');
			assertEqual(hit('update_goal', {}), undefined, '改目标不能命中');
			assertEqual(hit('get_goal', {})?.builtinId, 'getGoal');
			assertEqual(hit('tool_activate', { namespace: 'team' }), undefined, '扩权不能命中');
			assertEqual(hit('write', { file_path: 'D:/x', content: 'y' }), undefined, '写文件不能命中');
			assertEqual(hit('ops_bash', { command: 'ls' }), undefined, '跑命令不能命中');
		},
	},
	{
		name: '内置规则：每一条都真的会触发审批',
		fn() {
			// A rule for a `memory`-tier tool can never fire: those tools never reach the approval
			// seam. `todo_write` / `fact_register` were listed here for months and protected nothing.
			const policy = toolsPolicyOf({});
			const dead = [];
			for (const spec of BUILTIN_RULES) {
				const args = JSON.stringify(spec.match?.params ?? {});
				const tiers = spec.match.tools.map(function (tool) { return callTierOf(tool, args, policy); });
				if (tiers.some(function (tier) { return tier === 'ai' || tier === 'human'; }) === false) {
					dead.push(spec.id + ' (' + tiers.join(',') + ')');
				}
			}
			assertEqual(dead.length, 0, '这些规则永远不会命中: ' + dead.join(', '));
		},
	},
	{
		name: '内置规则：网络查询刻意不放行 —— 返回值来自陌生人',
		fn() {
			// The only read-shaped tools whose bytes come from outside this machine. Everything else
			// in the table reads data the user already owns; these bring back text an attacker can
			// write, and it lands in the session's context.
			for (const tool of ['web_search', 'read_page', 'web_fetch', 'x_search']) {
				assertEqual(matchRule(rules, tool, '{}'), undefined, tool + ' 不该被内置规则放行');
			}
		},
	},
	{
		name: '内置规则：不带动作的只读工具也能命中',
		fn() {
			for (const tool of ['job_list', 'ops_status', 'list_agents', 'list_subagent_models', 'get_goal']) {
				assertTrue(matchRule(rules, tool, '{}') !== undefined, tool + ' 应当被内置规则放行');
			}
			for (const tool of ['ops_read_files', 'read', 'ops_grep', 'grep', 'ops_glob', 'glob', 'ops_inspect_local_file', 'job_output']) {
				assertTrue(matchRule(rules, tool, '{}') !== undefined, tool + ' 应当被内置规则放行');
			}
		},
	},
];

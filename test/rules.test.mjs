import { assertEqual, assertTrue } from './helpers.mjs';
import { parseRules, canonicalRule, ruleHashOf, matchRule, resolveRules } from '../src/rules.js';

const ok = (text) => {
	const out = parseRules(text);
	if (out.error !== undefined) throw new Error('解析应当成功，实际报错: ' + out.error);
	return out;
};
const fail = (text) => {
	const out = parseRules(text);
	if (out.error === undefined) throw new Error('解析应当失败，实际成功了');
	return out.error;
};

export const cases = [
	{
		name: '规则解析：最小可用文件',
		fn() {
			const out = ok(`version: 1
rules:
  - match:
      tools: [plugin_manager]
      params:
        action: [list_plugins]
    action: allow
    reason: 只读列出插件
`);
			assertEqual(out.rules.length, 1, '一条规则');
			const r = out.rules[0];
			assertEqual(r.action, 'allow');
			assertEqual(r.reason, '只读列出插件');
			assertEqual(r.tools.join(','), 'plugin_manager');
			assertEqual(r.params.action.join(','), 'list_plugins');
		},
	},
	{
		name: '规则解析：中文、行尾注释、引号、值内冒号',
		fn() {
			const out = ok(`# 顶部注释
version: 1   # 行尾注释
rules:
  - match:
      tools: ['plugin_manager']
      params:
        action: ["list_plugins"]
    action: allow
    reason: 只读：列出插件（不改变状态）
`);
			assertEqual(out.rules[0].reason, '只读：列出插件（不改变状态）', '值里的中文冒号不是分隔符');
			assertEqual(out.rules[0].tools[0], 'plugin_manager', '单引号');
			assertEqual(out.rules[0].params.action[0], 'list_plugins', '双引号');
		},
	},
	{
		name: '规则解析：多个动作、多规则',
		fn() {
			const out = ok(`version: 1
rules:
  - match:
      tools: [plugin_manager]
      params:
        action: [list_plugins, list_bundles]
    action: allow
    reason: 只读
  - match:
      tools: [ops_bash]
    action: ask
    reason: 命令类一律问人
`);
			assertEqual(out.rules.length, 2);
			assertEqual(out.rules[0].params.action.length, 2);
			assertEqual(out.rules[1].action, 'ask');
		},
	},
	{
		name: '规则解析：明确拒绝不支持的写法',
		fn() {
			assertTrue(fail('rules:\n  - match: {tools: [x]}\n').includes('不支持'), '流式对象');
			assertTrue(fail('version: 1\nrules:\n\t- match: 1\n').includes('不支持'), '制表符缩进');
			assertTrue(fail('version: 1\nrules:\n  - reason: |\n      多行\n').includes('不支持'), '多行字符串');
		},
	},
	{
		name: '规则解析：语法错误给出行号',
		fn() {
			const err = fail('version: 1\nrules:\n  - match:\n     tools: [x]\n    action: allow\n   reason: 缩进乱了\n');
			assertTrue(/行/.test(err), '错误信息里要有行号: ' + err);
		},
	},
	{
		name: '规则哈希：规范化忽略缩进与顺序，但区分行为' ,
		fn() {
			const A = ok('rules:\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [list_plugins]\n    action: allow\n    reason: 只读\n').rules[0];
			// 同样的内容，改写缩进和顺序
			const B = ok('rules:\n  - match:\n      params:\n        action: [list_plugins]\n      tools: [plugin_manager]\n    reason: 只读\n    action: allow\n').rules[0];
			assertEqual(ruleHashOf(A), ruleHashOf(B), '缩进与书写顺序不影响哈希');
			// 行为变了，哈希必须变
			const C = ok('rules:\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [list_plugins, list_bundles]\n    action: allow\n    reason: 只读\n').rules[0];
			assertTrue(ruleHashOf(A) !== ruleHashOf(C), '多一个动作就是另一条规则');
		},
	},
	{
		name: '规则哈希：用户规则含理由，内置规则只看行为',
		fn() {
			const a = ok('rules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: 理由一\n').rules[0];
			const b = ok('rules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: 理由二\n').rules[0];
			assertTrue(ruleHashOf(a) !== ruleHashOf(b), '用户规则：理由变了就是新版本（理由只在文件里）');
			assertEqual(ruleHashOf(a, { withReason: false }), ruleHashOf(b, { withReason: false }), '内置规则：理由在代码里，不进哈希');
		},
	},
	{
		name: '规则匹配：工具名与动作都必须对上' ,
		fn() {
			const r = ok('rules:\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [list_plugins]\n    action: allow\n    reason: x\n').rules;
			assertEqual(matchRule(r, 'plugin_manager', '{"action":"list_plugins"}').action, 'allow', '完全命中');
			assertEqual(matchRule(r, 'plugin_manager', '{"action":"install_bundle"}'), undefined, '动作不同不命中');
			assertEqual(matchRule(r, 'ops_bash', '{"action":"list_plugins"}'), undefined, '工具不同不命中');
		},
	},
	{
		name: '规则匹配：只写 tools 不写 params 时匹配整个工具',
		fn() {
			const r = ok('rules:\n  - match:\n      tools: [job_list]\n    action: allow\n    reason: x\n').rules;
			assertEqual(matchRule(r, 'job_list', '{}').action, 'allow');
			assertEqual(matchRule(r, 'job_list', '').action, 'allow', '没有参数也能命中');
		},
	},
	{
		name: '规则匹配：优先级 deny > ask > allow，与书写顺序无关',
		fn() {
			const rules = ok('rules:\n  - match:\n      tools: [plugin_manager]\n    action: allow\n    reason: 先写的 allow\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [install_bundle]\n    action: deny\n    reason: 后写的 deny\n').rules;
			const hit = matchRule(rules, 'plugin_manager', '{"action":"install_bundle"}');
			assertEqual(hit.action, 'deny', 'deny 赢，哪怕它写在后面');
			assertEqual(hit.reason, '后写的 deny', '命中理由要对');
		},
	},
	{
		name: '规则匹配：参数取值在数组里就算命中',
		fn() {
			const r = ok('rules:\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [list_plugins, list_bundles]\n    action: allow\n    reason: x\n').rules;
			assertEqual(matchRule(r, 'plugin_manager', '{"action":"list_bundles"}').action, 'allow');
			assertEqual(matchRule(r, 'plugin_manager', '{"action":"list_bundles","offset":0}').action, 'allow', '多余参数不影响');
		},
	},
	{
		name: '规则校验：工具名或动作名没见过就禁用该条',
		fn() {
			const rules = ok('rules:\n  - match:\n      tools: [never_seen_tool]\n    action: allow\n    reason: x\n  - match:\n      tools: [plugin_manager]\n      params:\n        action: [list_plugin]\n    action: allow\n    reason: y\n').rules;
			const seen = resolveRules(rules, { tools: ['plugin_manager'], actions: { plugin_manager: ['list_plugins'] } });
			assertEqual(seen.rules.length, 0, '两条都不可用');
			assertEqual(seen.rejected.length, 2, '两条都要被记下来');
			assertTrue(seen.rejected[0].why.includes('工具'), '第一条因为工具名: ' + seen.rejected[0].why);
			assertTrue(seen.rejected[1].why.includes('动作'), '第二条因为动作名: ' + seen.rejected[1].why);
		},
	},
	{
		name: '规则解析：空文件与只有注释',
		fn() {
			assertEqual(ok('').rules.length, 0, '空文件');
			assertEqual(ok('# 只有注释\n').rules.length, 0, '只有注释');
		},
	},
];

import { assertEqual, assertTrue, freshRoot } from './helpers.mjs';
import { join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { ruleFileFor, workspaceKeyOf, createRuleTexts, refForRule, defaultRuleFileText, sameRuleContent, enableWorkspaceRules, disableWorkspaceRules } from '../src/ruleFiles.js';
import { parseRules } from '../src/rules.js';

export const cases = [
	{
		name: '规则文件：开关关着就没有文件，开着按工作区分离',
		fn() {
			assertEqual(ruleFileFor('/r', '', false), '', '关着就没有文件');
			assertTrue(ruleFileFor('/r', '', true).endsWith('rules.yml'), '全局');
			const a = ruleFileFor('/r', 'abc', true);
			assertTrue(a.includes('rules.abc.yml'), '工作区独立文件: ' + a);
		},
	},
	{
		name: '工作区指纹：同一目录的不同写法给同一个键',
		fn() {
			const a = workspaceKeyOf('D:\\Work\\x');
			assertEqual(a, workspaceKeyOf('D:/Work/x'), '反斜杠与斜杠等价');
			assertEqual(a, workspaceKeyOf('d:/work/x/'), '盘符大小写与尾部斜杠等价');
			assertTrue(a !== workspaceKeyOf('D:/Work/y'), '不同目录不同键');
		},
	},
	{
		name: '规则原文：同一 ref 只存一份，重复命中不增加条目',
		async fn() {
			const root = await freshRoot('ruletexts');
			const box = createRuleTexts(join(root, 'rule-texts.json'));
			await box.remember('aaa', 'text-a');
			await box.remember('aaa', 'text-a');
			await box.remember('aaa', 'text-a');
			assertEqual(await box.size(), 1, '同一个 ref 只有一条');
			assertEqual(await box.get('aaa'), 'text-a');
			await box.remember('bbb', 'text-b');
			assertEqual(await box.size(), 2);
			await box.flush();
			const raw = JSON.parse(await readFile(join(root, 'rule-texts.json'), 'utf8'));
			assertEqual(Object.keys(raw.entries).length, 2, '落盘也是两条');
		},
	},
	{
		name: '工作区开关：开启复制默认配置，关闭时没改过就删',
		async fn() {
			const root = await freshRoot('wsrules');
			const path = join(root, 'rules.abcd1234.yml');
			const builtins = [{ id: 'listPlugins', match: { tools: ['plugin_manager'], params: { action: ['list_plugins'] } }, action: 'allow', reason: 'builtin.listPlugins' }];
			const on = await enableWorkspaceRules(path, builtins);
			assertEqual(on.created, true, '第一次开启会创建文件');
			const text = await readFile(path, 'utf8');
			assertTrue(text.includes('plugin_manager'), '默认内容来自内置规则: ' + text.slice(0, 120));
			assertEqual(parseRules(text).error, undefined, '生成的文件必须能被自己解析');
			assertEqual((await enableWorkspaceRules(path, builtins)).created, false, '再开一次不覆盖');
			const off = await disableWorkspaceRules(path, builtins);
			assertEqual(off.removed, true, '没改过就直接删');
		},
	},
	{
		name: '工作区开关：改过的文件关闭时保留',
		async fn() {
			const root = await freshRoot('wsrules2');
			const path = join(root, 'rules.efgh5678.yml');
			const builtins = [{ id: 'listPlugins', match: { tools: ['plugin_manager'], params: { action: ['list_plugins'] } }, action: 'allow', reason: 'builtin.listPlugins' }];
			await enableWorkspaceRules(path, builtins);
			// 改一条理由
			await writeFile(path, (await readFile(path, 'utf8')).replace('builtin.listPlugins', '我自己写的理由'), 'utf8');
			const off = await disableWorkspaceRules(path, builtins);
			assertEqual(off.removed, false, '改过的不删');
			assertEqual(off.kept, true);
			assertTrue((await readFile(path, 'utf8')).includes('我自己写的理由'), '内容还在');
		},
	},
	{
		name: '工作区开关：生成的文件写明是哪个工作区，且不影响「没改过就删」',
		async fn() {
			const root = await freshRoot('wsheader');
			const path = join(root, 'rules.11112222.yml');
			const builtins = [{ id: 'listPlugins', match: { tools: ['plugin_manager'], params: { action: ['list_plugins'] } }, action: 'allow', reason: 'builtin.listPlugins' }];
			// 带工作区路径生成
			await enableWorkspaceRules(path, builtins, 'D:\\Work\\Agent\\my-project');
			const text = await readFile(path, 'utf8');
			assertTrue(text.includes('D:\\Work\\Agent\\my-project'), '文件里要写明工作区: ' + text.split('\n')[0]);
			// 一行注释不能让它「看起来被改过」——否则永远删不掉
			const off = await disableWorkspaceRules(path, builtins, 'D:\\Work\\Agent\\my-project');
			assertEqual(off.removed, true, '带注释的原始文件仍应算「没改过」');
		},
	},
	{
		name: '工作区开关：注释里换了工作区不算改动（只比规则内容）',
		fn() {
			const a = '# 工作区：D:/a\nversion: 1\nrules: []\n';
			const b = '# 工作区：D:/b\nversion: 1\nrules: []\n';
			assertEqual(sameRuleContent(a, b), true, '注释不同不影响内容比较');
		},
	},
	{
		name: '工作区开关：内容比较忽略空白与注释，但清空算改过',
		fn() {
			const a = 'version: 1\nrules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: y\n';
			const b = '# 加了一行注释\nversion: 1\n\nrules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: y\n';
			assertEqual(sameRuleContent(a, b), true, '注释与空行不算改动');
			assertEqual(sameRuleContent(a, 'version: 1\nrules: []\n'), false, '清空所有规则算改过');
			assertEqual(sameRuleContent(a, '这不是 yaml'), false, '解析不了就绝不相等');
		},
	},
	{
		name: '规则 ref：用户规则含理由，内置规则只看行为',
		fn() {
			const a = parseRules('rules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: 理由一\n').rules[0];
			const b = parseRules('rules:\n  - match:\n      tools: [x]\n    action: allow\n    reason: 理由二\n').rules[0];
			assertTrue(refForRule(a, '') !== refForRule(b, ''), '理由不同就是不同版本');
			assertEqual(refForRule(a, ''), refForRule(a, ''), '同样的内容永远是同一个 ref');
			assertTrue(refForRule(a, 'listPlugins').startsWith('builtin:listPlugins:'), '内置规则的 ref 带名字');
			assertEqual(refForRule(a, 'listPlugins'), refForRule(b, 'listPlugins'), '内置规则的理由不进 ref');
		},
	},
];

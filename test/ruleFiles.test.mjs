import { assertEqual, assertTrue, freshRoot } from './helpers.mjs';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { ruleFileFor, workspaceKeyOf, createRuleTexts, refForRule } from '../src/ruleFiles.js';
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

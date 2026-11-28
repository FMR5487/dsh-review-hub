import { assertEqual, assertTrue } from './helpers.mjs';
import { toJson, toCsv, EXPORT_FIELDS } from '../src/export.js';

/** A row whose command is 1800 characters — longer than the panel's head+tail shaping. */
const longCommand = 'cd /x && ' + 'echo step && '.repeat(120) + 'echo end';
const row = {
	ts: 1700000000000,
	sessionId: 'session-1',
	toolName: 'ops_bash',
	outcome: 'allowed-once',
	decidedBy: 'rule',
	riskLevel: 'unknown',
	riskRule: '',
	decisionMs: 3,
	argsSummary: 'cd /x && echo step && … (1400 chars omitted) … && echo end',
	argsText: JSON.stringify({ command: longCommand, description: 'x' }),
	reason: '只读列出插件',
	ruleRef: 'builtin:listPlugins:9ff351ebf431',
};

export const cases = [
	{
		name: '导出：长命令不再被省略号截断',
		fn() {
			const rows = JSON.parse(toJson([row])).rows;
			assertTrue(rows[0].argsSummary.includes('chars omitted') === false, '导出里不该再有省略标记');
			assertTrue(rows[0].argsSummary.length > 1000, '应当是完整命令: ' + rows[0].argsSummary.length);
			assertTrue(rows[0].argsSummary.endsWith('echo end'), '结尾完整');
		},
	},
	{
		name: '导出：仍然脱敏',
		fn() {
			const secret = Object.assign({}, row, { argsText: JSON.stringify({ command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrst" https://x' }) });
			const out = JSON.parse(toJson([secret])).rows[0].argsSummary;
			assertTrue(out.includes('sk-abcdefghijklmnopqrst') === false, '凭据不能进导出: ' + out);
		},
	},
	{
		name: '导出：非命令类参数 JSON 有 2000 字符上限',
		fn() {
			const big = Object.assign({}, row, { toolName: 'write', argsText: JSON.stringify({ file_path: 'D:/x', content: 'y'.repeat(5000) }) });
			const out = JSON.parse(toJson([big])).rows[0].argsSummary;
			assertTrue(out.length <= 2100, '不能无上限: ' + out.length);
			assertTrue(out.length > 1000, '也不该退回到 240 的小摘要');
		},
	},
	{
		name: '导出：规则行带 ruleRef，且附带被引用到的规则原文',
		fn() {
			const doc = JSON.parse(toJson([row], { ruleTexts: { 'builtin:listPlugins:9ff351ebf431': '{"action":"allow"}' } }));
			assertEqual(doc.rows[0].ruleRef, 'builtin:listPlugins:9ff351ebf431');
			assertEqual(doc.ruleTexts['builtin:listPlugins:9ff351ebf431'], '{"action":"allow"}');
			assertTrue(EXPORT_FIELDS.includes('ruleRef'), 'ruleRef 要在字段表里');
		},
	},
	{
		name: '导出：没有 ruleTexts 时 JSON 结构不变',
		fn() {
			const doc = JSON.parse(toJson([row]));
			assertEqual(doc.ruleTexts, undefined, '没有就不出现这个键');
		},
	},
	{
		name: '导出：CSV 里的长命令也完整',
		fn() {
			const csv = toCsv([row]);
			assertTrue(csv.includes('chars omitted') === false);
			assertTrue(csv.includes('echo end'), 'CSV 也要完整');
		},
	},
];

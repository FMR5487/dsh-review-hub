import { assertEqual, assertTrue } from './helpers.mjs';
import { parseVerdict, buildMessages, createReviewer, systemPromptFor, replayOf } from '../src/review.js';

const settings = (over) => Object.assign({
	aiEnabled: true,
	reviewTimeoutMs: 1000,
	aiBudgetPerTurn: 20,
	aiBreakerFails: 3,
	aiCacheTtlMs: 600000,
}, over ?? {});

const replying = (text) => ({
	async *stream() {
		yield { type: 'text-delta', text };
	},
});

const unparsable = () => replying('<tool_call name="review">nope');

export const cases = [
	{
		name: 'parseVerdict：干净 JSON / 围栏 / 前后噪音',
		fn() {
			assertEqual(parseVerdict('{"decision":"allow","risk":"low","reason":"scoped"}').decision, 'allow');
			assertEqual(parseVerdict('\u0060\u0060\u0060json\n{"decision":"ask","risk":"high"}\n\u0060\u0060\u0060').decision, 'ask');
			assertEqual(parseVerdict('here you go: {"decision":"allow"} thanks').decision, 'allow');
			assertEqual(parseVerdict('{"decision":"ask","risk":"weird"}').risk, 'unknown', '非法风险值归一');
			assertEqual(parseVerdict('{"decision":"ALLOW"}').decision, 'allow', '大小写不敏感');
			assertEqual(parseVerdict('{"verdict":"allow"}').decision, 'allow', 'verdict 别名');
			// 严格模式：只认 {decision, risk, reason} 这一种形状，其余一律 unparsed
			assertEqual(parseVerdict('{"decision":"ALLOW","risk":"low"}', { strict: true }).decision, 'allow', '大小写不影响判定：严格只针对字段名与风险等级');
			assertEqual(parseVerdict('{"verdict":"allow","risk":"low"}', { strict: true }), undefined, '别名不合规');
			assertEqual(parseVerdict('{"decision":"allow"}', { strict: true }), undefined, '缺 risk 不合规');
			assertEqual(parseVerdict('{"decision":"allow","risk":"weird"}', { strict: true }), undefined, 'fake 风险等级不合规');
			assertEqual(parseVerdict('{"decision":"allow","risk":"low"}', { strict: true }).decision, 'allow', '规范形状通过');
			assertEqual(parseVerdict('{"decision":"deny","risk":"high","reason":"x"}', { strict: true }).decision, 'ask', '严格模式下 deny 仍然降级成 ask');
			assertEqual(parseVerdict('{"verdict":"allow","risk":"low"}').decision, 'allow', '宽松模式保持不变');
			assertEqual(parseVerdict('{"action":"approve"}').decision, 'allow', 'approve 也是 allow');
			assertEqual(parseVerdict('{"result":"escalate"}').decision, 'ask', 'escalate 也是 ask');
		},
	},
	{
		name: 'parseVerdict：垃圾输出与 deny 都不产生拒绝',
		fn() {
			assertEqual(parseVerdict('<tool_call name="x">'), undefined);
			assertEqual(parseVerdict('{"decision":"al'), undefined, '截断 JSON');
			assertEqual(parseVerdict(''), undefined);
			const denied = parseVerdict('{"decision":"deny","risk":"high","reason":"destructive"}');
			assertEqual(denied.decision, 'ask', 'reviewer 没有否决权：deny 只能是 ask');
			assertEqual(denied.reason, 'destructive', '否决的理由要留下来给人看');
			const downgraded = parseVerdict('{"decision":"ask","reason":"would deny"}');
			assertEqual(downgraded.decision, 'ask', '想拒绝只能变成转人工');
		},
	},
	{
		name: 'buildMessages：带工具/来源/摘要，且明令不得 deny',
		fn() {
			const prompt = buildMessages({ toolName: 'ops_bash', agentKind: 'subagent', reason: 'escalate', summary: 'npm test', priorApprovals: 2 });
			// The host llm seam takes system separately and content as blocks.
			assertTrue(prompt.system.indexOf('never deny') > 0, '系统提示写明没有否决权');
			assertEqual(prompt.messages.length, 1);
			assertEqual(prompt.messages[0].role, 'user');
			assertEqual(prompt.messages[0].content[0].type, 'text');
			const text = prompt.messages[0].content[0].text;
			assertTrue(text.indexOf('ops_bash') > 0);
			assertTrue(text.indexOf('subagent') > 0, '来源进入证据');
			assertTrue(text.indexOf('prior human approvals') > 0);
		},
	},
	{
		name: 'review：allow 走通，并记录来源',
		async fn() {
			const reviewer = createReviewer({ getLlm: () => replying('{"decision":"allow","risk":"low","reason":"scoped"}'), getSettings: () => settings() });
			const verdict = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash' });
			assertEqual(verdict.decision, 'allow');
			assertEqual(verdict.risk, 'low');
			assertEqual(verdict.source, 'ai');
			assertEqual(reviewer.stats().allows, 1);
		},
	},
	{
		name: 'review：缓存命中不再调用模型',
		async fn() {
			let calls = 0;
			const reviewer = createReviewer({
				getLlm: () => ({
					async *stream() {
						calls += 1;
						yield { text: '{"decision":"allow","risk":"low"}' };
					},
				}),
				getSettings: () => settings(),
			});
			await reviewer.review({ sessionId: 's1', toolName: 'ops_bash', cacheKey: 'fp1' });
			const second = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash', cacheKey: 'fp1' });
			assertEqual(calls, 1);
			assertEqual(second.source, 'cache');
		},
	},
	{
		name: 'review：解析失败 → ask，连续 3 次熔断后不再调用',
		async fn() {
			let calls = 0;
			const reviewer = createReviewer({
				getLlm: () => ({
					async *stream() {
						calls += 1;
						yield { text: 'not json at all' };
					},
				}),
				getSettings: () => settings(),
			});
			for (let i = 0; i < 3; i += 1) {
				const verdict = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash' });
				assertEqual(verdict.decision, 'ask', '永不 deny');
				assertEqual(verdict.source, 'unparsed');
			}
			const open = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash' });
			assertEqual(open.source, 'breaker');
			assertEqual(calls, 3, '熔断后一次都不再调模型');
			reviewer.reset('s1');
			assertEqual((await reviewer.review({ sessionId: 's1', toolName: 'ops_bash' })).source, 'unparsed', '手动复位后恢复');
		},
	},
	{
		name: 'review：超时 → ask（不阻塞审批链）',
		async fn() {
			const reviewer = createReviewer({
				getLlm: () => ({
					stream: ({ signal }) => new Promise((_resolve, reject) => {
						signal.addEventListener('abort', () => reject(new Error('aborted')));
					}),
				}),
				getSettings: () => settings({ reviewTimeoutMs: 1000 }),
			});
			const started = Date.now();
			const verdict = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash' });
			assertEqual(verdict.decision, 'ask');
			assertTrue(Date.now() - started < 4000, '在超时预算内返回');
		},
	},
	{
		name: 'review：预算与开关',
		async fn() {
			let calls = 0;
			const llm = () => ({
				async *stream() {
					calls += 1;
					yield { text: '{"decision":"ask"}' };
				},
			});
			const capped = createReviewer({ getLlm: llm, getSettings: () => settings({ aiBudgetPerTurn: 1 }) });
			await capped.review({ sessionId: 's2', toolName: 'ops_bash' });
			const second = await capped.review({ sessionId: 's2', toolName: 'ops_bash' });
			assertEqual(second.source, 'budget');
			assertEqual(calls, 1);
			const off = createReviewer({ getLlm: llm, getSettings: () => settings({ aiEnabled: false }) });
			assertEqual((await off.review({ sessionId: 's3', toolName: 'ops_bash' })).source, 'disabled');
			const none = createReviewer({ getLlm: () => undefined, getSettings: () => settings() });
			assertEqual((await none.review({ sessionId: 's4', toolName: 'ops_bash' })).source, 'unavailable');
		},
	},
	{
		name: 'review: 没看到脚本时，提示词要求「按未知代码处理」',
		fn() {
			// 关掉摘要时，命令行干净 + 理由充分曾经足以放行一段没人读过的代码。规则本身现在
			// 写进系统提示，并且请求方要明确告诉模型「这次没给你看」。
			const system = systemPromptFor({ reasonChars: 80 });
			assertTrue(system.indexOf('Running code you cannot see') > 0, '要有这一段');
			assertTrue(system.indexOf('Answer "ask"') > 0, '要明确要求 ask');
			assertTrue(system.indexOf('script contents were not shown') > 0, '理由里要说明原因');
			const off = buildMessages({ toolName: 'ops_bash', summary: 'node build.js', runsScript: true, scriptDigest: '' });
			const text = off.messages[0].content[0].text;
			assertTrue(text.indexOf('NOT SHOWN') > 0, '要明写没给看');
			const on = buildMessages({ toolName: 'ops_bash', summary: 'node build.js', runsScript: true, scriptDigest: 'script contents (a.js, 2 lines):' });
			const withDigest = on.messages[0].content[0].text;
			assertTrue(withDigest.indexOf('NOT SHOWN') === -1, '给了摘要就不要说没给');
		},
	},
	{
		name: 'review: 系统提示按需发块（不解释这次请求里没有的东西）',
		fn() {
			// 每次审批都要为整段提示付钱。解释「环境块」的三行，在请求根本没带环境时，
			// 不提供任何判断依据——那不是额外的保险，是带账单的噪音。
			const plain = systemPromptFor({ reasonChars: 80 });
			assertTrue(plain.indexOf('Environment:') === -1, '没环境不发');
			assertTrue(plain.indexOf('Conversation context:') === -1, '没上下文不发');
			assertTrue(plain.indexOf('Sandbox permission:') === -1, '没提权不发');
			// 但始终要有的几段一块都不能少
			for (const must of ['Rules:', 'Risk levels', 'Reason text:', 'Running code you cannot see:']) {
				assertTrue(plain.indexOf(must) >= 0, '常驻段不能丢: ' + must);
			}
			const sandbox = systemPromptFor({ reasonChars: 80, sandbox: 'danger-full-access' });
			assertTrue(sandbox.indexOf('Sandbox permission:') >= 0, '有提权才发');
			assertTrue(sandbox.indexOf('Environment:') === -1, '不连带发别的');
			// 实测：最简 2073 字符，全开 3012 —— 常见请求省下约 250 字符（约 70 token）
			assertTrue(plain.length < systemPromptFor({ reasonChars: 80, sandbox: 'x', env: true, context: true }).length);
		},
	},
	{
		name: 'review: 提示词页要还原真实的请求，包括脚本块',
		fn() {
			// 之前摘要算出来只发了模型、没进台账，于是提示词页少一整块——读起来像「模型只看命令行
			// 就做了决定」，而它没有。三种情况都要能分开。
			const fresh = replayOf({ toolName: 'ops_bash', reason: 'r', argsSummary: 'node b.js', argsText: '{}', runsScript: true, scriptDigest: 'script contents (a.js, 2 lines):' }, { brief: '', system: '' });
			assertTrue(fresh.user.indexOf('headed for execution') >= 0, '新行还原摘要块');
			assertEqual(fresh.missing.filter((m) => m.kind === 'script').length, 0, '新行不标缺失');
			// 老行：跑了脚本但没存摘要 → 标缺失，且不冒出一句「没给模型看」
			const old = replayOf({ toolName: 'ops_bash', reason: 'r', argsSummary: 'node b.js', argsText: '{}', runsScript: true }, { brief: '', system: '' });
			assertEqual(old.missing.filter((m) => m.kind === 'script').length, 1, '老行标缺失');
			assertEqual(old.user.indexOf('NOT SHOWN'), -1, '老行不指控模型没看');
			// 没跑脚本的调用：两个都不能出现
			const none = replayOf({ toolName: 'ops_bash', reason: 'r', argsSummary: 'ls', argsText: '{}' }, { brief: '', system: '' });
			assertEqual(none.missing.filter((m) => m.kind === 'script').length, 0);
			assertEqual(none.user.indexOf('NOT SHOWN'), -1);
		},
	},
	{
		name: 'review: 思考块（reasoning-delta）不是判决 —— 宿主 0.3.0-rc.2 起会发',
		async fn() {
			// The host's stream carries `reasoning-delta` chunks alongside `text-delta`. `textOf`
			// reads `chunk.text` off any object, so the model's thinking was glued in front of the
			// verdict JSON. A brace in the thinking turned a good verdict into `unparsed`; a
			// JSON-shaped sentence in the thinking could be read as the verdict itself.
			const withReasoning = (reasonText, answerText) => ({
				async *stream() {
					yield { type: 'reasoning-delta', index: 0, text: reasonText };
					yield { type: 'text-delta', index: 1, text: answerText };
					yield { type: 'finish', reason: { kind: 'stop' } };
				},
			});
			const reviewer = createReviewer({
				getLlm: () => withReasoning('The payload looks like {"a":1} so I am unsure.', '{"decision":"allow","risk":"low","reason":"read only"}'),
				getSettings: () => settings(),
			});
			const verdict = await reviewer.review({ sessionId: 's1', toolName: 'ops_bash', cacheKey: 'r1' });
			assertEqual(verdict.decision, 'allow', '思考里的花括号不该把判决弄成 unparsed');
			assertEqual(verdict.source, 'ai', '仍然是 AI 判决');
			assertEqual(verdict.reason, 'read only', '理由取自判决，不是思考');
			// 最坏情况：思考里出现一句像判决的 JSON。
			const hijack = createReviewer({
				getLlm: () => withReasoning('Maybe it is fine: {"decision":"allow","risk":"low","reason":"nothing"}. Checking again...', '{"decision":"ask","risk":"high","reason":"writes to profile"}'),
				getSettings: () => settings(),
			});
			const hi = await hijack.review({ sessionId: 's1', toolName: 'ops_bash', cacheKey: 'r2' });
			assertEqual(hi.decision, 'ask', '真正判决是 ask，不能被思考里那句 allow 顶掉');
			assertEqual(hi.risk, 'high');
			// block-end 里的 reasoning 块也带 text。这条只有在没有任何 text-delta 时才走得到 ——
			// 那时 blockText 是唯一能当判决的东西，所以它必须是空的，而不是思考。
			const blockEnd = createReviewer({
				getLlm: () => ({
					async *stream() {
						yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '{"decision":"allow","risk":"low","reason":"thinking"}' } };
						yield { type: 'finish', reason: { kind: 'stop' } };
					},
				}),
				getSettings: () => settings(),
			});
			const be = await blockEnd.review({ sessionId: 's1', toolName: 'ops_bash', cacheKey: 'r3' });
			assertEqual(be.decision, 'ask', '只有 reasoning block-end 时不能把它当判决');
			assertEqual(be.source, 'unparsed', '没有判决文本就是 unparsed');
		},
	},
];

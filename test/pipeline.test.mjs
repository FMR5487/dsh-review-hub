import { assertEqual, assertTrue, fakeCtx, freshRoot } from './helpers.mjs';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fingerprint } from '../src/store.js';

const HUMAN_WAIT_MS = 320;

/** A model stub: one reply, streamed. */
const replying = (text) => ({
	async *stream() {
		yield { text };
	},
});

async function boot(name, llm) {
	const { ctx, listeners } = fakeCtx();
	if (llm !== undefined) ctx.llm = llm;
	const mod = await import('../src/index.js');
	const root = await freshRoot(name);
	mod.apply(ctx, { root });
	await new Promise((resolve) => setTimeout(resolve, 30));
	const answer = mod.__internals.answerer;
	const store = mod.__internals.storeOf();
	return { mod, ctx, listeners, answer, store, root };
}

/** next() that behaves like the human prompt: resolves after HUMAN_WAIT_MS. */
const humanNext = (outcome = 'allowed-once', wait = HUMAN_WAIT_MS) => () => new Promise((resolve) => setTimeout(() => resolve(outcome), wait));

function request(toolName, callId, sessionId, extra = {}) {
	const events = [{ type: 'tool/call', data: { callId, name: toolName, arguments: JSON.stringify(extra.args ?? { command: 'npm test' }) } }];
	return Object.assign({ toolName, callId, reason: 'sandbox escalation', agent: { id: sessionId, session: { events } } }, extra.rest ?? {});
}

export const cases = [
	{
		name: '一次人工放行：decidedBy=human，且被记进记忆',
		async fn() {
			const { answer, store } = await boot('pipe-human');
			const req = request('ops_bash', 'c1', 's1');
			const outcome = await answer(req, humanNext());
			assertEqual(outcome, 'allowed-once');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows.length, 1);
			assertEqual(rows[0].decidedBy, 'human');
			const fp = fingerprint('ops_bash', JSON.stringify({ command: 'npm test' }));
			assertEqual((await store.memoryEntry('s1', fp)).count, 1);
		},
	},
	{
		name: '第三次人工放行后，第四次直接记忆通过（不调用 next）',
		async fn() {
			const { answer, store } = await boot('pipe-memory');
			for (let i = 0; i < 3; i += 1) {
				await answer(request('ops_bash', 'c' + i, 's1'), humanNext());
			}
			const fp = fingerprint('ops_bash', JSON.stringify({ command: 'npm test' }));
			assertEqual((await store.memoryEntry('s1', fp)).count, 3);
			let called = false;
			const spy = () => { called = true; return Promise.resolve('rejected'); };
			const outcome = await answer(request('ops_bash', 'c9', 's1'), spy);
			assertEqual(outcome, 'allowed-once', '记忆直接放行');
			assertEqual(called, false, '根本不用问人工');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'memory');
			assertEqual(rows[0].memoryCount, 3);
			assertEqual((await store.memoryEntry('s1', fp)).count, 3, '记忆通过不再加计数');
		},
	},
	{
		name: '硬风险不进记忆：批三次也仍然转人工',
		async fn() {
			const { answer, store } = await boot('pipe-hardrisk');
			const risky = () => request('ops_bash', 'r' + Math.random(), 's1', { args: { command: 'rm -rf /d/Work/tmp' } });
			for (let i = 0; i < 3; i += 1) await answer(risky(), humanNext());
			let called = false;
			const spy = () => { called = true; return Promise.resolve('allowed-once'); };
			await answer(risky(), spy);
			assertEqual(called, true, '第 4 次仍然问人工');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].riskLevel, 'high');
			assertEqual(rows[0].riskRule, 'delete');
			assertEqual((await store.memoryRows('s1')).length, 0, '一条记忆都没留下');
		},
	},
	{
		name: '放宽的删除：送 AI 判，但永远学不进记忆',
		async fn() {
			// The one relaxation: a single named file goes to the reviewer instead of straight to a
			// human. This test is about what it does NOT buy — a relaxed delete never advances the
			// memory counter, so no number of approvals can turn it into an auto-pass.
			let calls = 0;
			const llm = {
				async *stream() {
					calls += 1;
					yield { text: '{"decision":"allow","risk":"high","reason":"one named probe file"}' };
				},
			};
			const { answer, store } = await boot('pipe-relaxed', llm);
			// A different probe name per round on purpose: the verdict cache is keyed on the argument
			// fingerprint, so repeating one command would answer from cache and the reviewer would be
			// called once — which would make this test pass for the wrong reason.
			const del = () => {
				const name = 'probe-' + Math.random().toString(16).slice(2, 8) + '.mjs';
				return request('ops_bash', 'd' + Math.random(), 's1', { args: { command: 'node ' + name + '; rm -f ' + name } });
			};
			for (let i = 0; i < 4; i += 1) await answer(del(), humanNext());
			assertEqual(calls, 4, '每一次都送到评审员，记忆不接管');
			assertEqual((await store.memoryRows('s1')).length, 0, '一条记忆都没留下');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].deleteRelaxed, 'single', '台账记下为什么它可判');
			assertEqual(rows[0].riskRule, 'delete');
			assertEqual(rows[0].riskLevel, 'high', '风险仍是高');
		},
	},
	{
		name: 'run_code 里的 fs.unlinkSync 走完整链路：不再落到记忆档',
		async fn() {
			// Before 2026-12-02 this shape matched no hard-risk class at all, so it was tier=memory:
			// three approvals and it would pass silently. The bug was never "wrong colour", it was a
			// deletion that could be learned.
			const { answer, store } = await boot('pipe-jsdelete');
			const call = () => {
				const name = 'p-' + Math.random().toString(16).slice(2, 8) + '.mjs';
				return request('run_code', 'j' + Math.random(), 's1', {
					args: { code: "const fs = await import('node:fs'); fs.unlinkSync('" + name + "');" },
				});
			};
			for (let i = 0; i < 3; i += 1) await answer(call(), humanNext());
			let asked = false;
			const spy = () => { asked = true; return Promise.resolve('allowed-once'); };
			await answer(call(), spy);
			assertEqual(asked, true, '第 4 次仍然问人工，没有学成自动放行');
			assertEqual((await store.memoryRows('s1')).length, 0);
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].riskRule, 'delete');
			assertEqual(rows[0].deleteRelaxed, 'single');
		},
	},
	{
		name: '放宽的删除：台账 riskLevel 记 high，与面板上看到的一致',
		async fn() {
			// The live probe found this: the row said "high" on screen and "unknown" in the ledger,
			// because finished.riskLevel read hardRisk alone — and a relaxed delete has none.
			const { answer, store } = await boot('pipe-relaxed-risk');
			// `echo … > p.mjs` is what makes a deletion "created in this line"; running a file that
			// already existed is still the single-file case.
			await answer(request('ops_bash', 'x1', 's1', { args: { command: "echo hi > p.mjs; node p.mjs; rm -f p.mjs" } }), humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertEqual(row.deleteRelaxed, 'scratch');
			assertEqual(row.riskLevel, 'high', '面板说高，台账也要说高');
			assertEqual(row.riskRule, 'delete');
			// A call with no hard risk at all keeps the old value.
			await answer(request('write', 'w1', 's1', { args: { file_path: 'D:/a.txt' } }), humanNext());
			const plain = (await store.query({ session: 's1' })).entries[0];
			assertEqual(plain.riskLevel, 'unknown');
		},
	},
	{
		name: '台账：模型名只写给真的评审过的行',
		async fn() {
			// 1.0.59 copied routeModel into aiModel on every row so failed reviews would not bucket
			// as (unknown); store.js already did that on its own. The extra copy made "aiModel"
			// mean "this session's lane" instead of "who judged it", so rule- and memory-decided
			// rows started showing a model in the panel (2026-12-02).
			const { answer, store } = await boot('pipe-model-field');
			// Pinned, so routeOf has something to write: without it the test would pass by silence.
			await store.writeSettings({ reviewerModel: 'p/pinned-lane' });
			await new Promise((resolve) => setTimeout(resolve, 40));
			await answer(request('plugin_manager', 'r1', 's1', { args: { action: 'list_plugins' } }), humanNext());
			for (let i = 0; i < 4; i += 1) await answer(request('ops_bash', 'c' + i, 's1'), humanNext());
			const rows = (await store.query({ session: 's1' })).entries;
			const rule = rows.find((row) => row.decidedBy === 'rule');
			const memory = rows.find((row) => row.decidedBy === 'memory');
			assertTrue(rule !== undefined, '内置规则应当放行 plugin_manager list_plugins');
			assertEqual(rule.aiModel, undefined, '规则放行的行不该有模型名');
			assertEqual(rule.routeModel, 'p/pinned-lane', '但这条会话的线路仍然记下来');
			assertTrue(memory !== undefined, '第四次应当由记忆放行');
			assertEqual(memory.aiModel, undefined, '记忆放行的行不该有模型名');
		},
	},
	{
		name: '会话隔离：别的会话同一操作仍然转人工',
		async fn() {
			const { answer, store } = await boot('pipe-session');
			for (let i = 0; i < 3; i += 1) await answer(request('ops_bash', 'c' + i, 's1'), humanNext());
			let called = false;
			const spy = () => new Promise((resolve) => setTimeout(() => { called = true; resolve('allowed-once'); }, HUMAN_WAIT_MS));
			await answer(request('ops_bash', 'x1', 's2'), spy);
			assertEqual(called, true, 's2 没有记忆，必须问人工');
			assertEqual((await store.memoryRows('s2')).length, 1, 's2 自己学到第 1 次');
			assertEqual((await store.memoryRows('s1')).length, 1);
		},
	},
	{
		name: '链路抛错：回落 unavailable，仍然记一行',
		async fn() {
			const { answer, store } = await boot('pipe-throw');
			const outcome = await answer(request('write', 'w1', 's1', { args: { file_path: 'D:/a.txt' } }), () => { throw new Error('boom'); });
			assertEqual(outcome, 'unavailable');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows.length, 1);
			assertEqual(rows[0].decidedBy, 'fallback');
			assertTrue(String(rows[0].note).indexOf('boom') > 0, '记下原因');
		},
	},
	{
		name: '瞬时应答被标成 external（别的 answerer 抢答）',
		async fn() {
			const { answer, store } = await boot('pipe-external');
			await answer(request('ops_bash', 'e1', 's1'), () => Promise.resolve('allowed-once'));
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'external');
			assertEqual((await store.memoryRows('s1')).length, 0, 'external 不教记忆');
		},
	},
	{
		name: 'AI 通过：reviewer 说 allow 时不问人工，归属记成 ai',
		async fn() {
			const { answer, store } = await boot('pipe-ai-allow', replying('{"decision":"allow","risk":"low","reason":"scoped rebuild"}'));
			let called = false;
			const spy = () => { called = true; return Promise.resolve('rejected'); };
			const outcome = await answer(request('ops_bash', 'a1', 's1'), spy);
			assertEqual(outcome, 'allowed-once');
			assertEqual(called, false, 'AI 放行就不用弹人工');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'ai');
			assertEqual(rows[0].riskLevel, 'low');
			assertEqual(rows[0].aiSource, 'ai');
			assertTrue(String(rows[0].aiReason).indexOf('scoped') >= 0, '理由入账');
			assertEqual((await store.memoryRows('s1')).length, 0, 'AI 放行不教记忆');
		},
	},
	{
		name: 'AI 拿不准：转人工，人工批了才计数',
		async fn() {
			const { answer, store } = await boot('pipe-ai-ask', replying('{"decision":"ask","risk":"medium","reason":"unclear scope"}'));
			const outcome = await answer(request('ops_bash', 'a2', 's1'), humanNext());
			assertEqual(outcome, 'allowed-once');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'human');
			assertEqual(rows[0].riskLevel, 'medium', 'AI 的风险判断仍然入账');
			assertEqual((await store.memoryRows('s1')).length, 1, '人工放行才教记忆');
		},
	},
	{
		name: '没有 llm 服务：直接转人工，链路不报错',
		async fn() {
			const { answer, store } = await boot('pipe-ai-none');
			const outcome = await answer(request('ops_bash', 'a3', 's1'), humanNext());
			assertEqual(outcome, 'allowed-once');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'human');
		},
	},
	{
		name: 'AI 熔断：连续垃圾输出后退回人工，且不再调模型',
		async fn() {
			let calls = 0;
			const llm = {
				async *stream() {
					calls += 1;
					yield { text: '<tool_call name="x">' };
				},
			};
			const { answer, store } = await boot('pipe-ai-breaker', llm);
			// Distinct commands on purpose: one repeated operation would reach the memory
			// threshold first and never touch the reviewer at all (that layering is correct).
			const distinct = (i) => request('ops_bash', 'b' + i, 's1', { args: { command: 'npm test -- ' + i } });
			for (let i = 0; i < 3; i += 1) {
				await answer(distinct(i), humanNext());
			}
			const afterBreak = await answer(distinct(9), humanNext());
			assertEqual(afterBreak, 'allowed-once');
			assertEqual(calls, 3, '熔断后一次都不再调模型');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].decidedBy, 'human', '熔断期间全部走人工');
			assertEqual(rows[0].aiSource, 'breaker');
		},
	},
	{
		name: '快照钩子挂在 tools/pre-execute 上，永远返回 next()',
		async fn() {
			const { listeners, mod } = await boot('pipe-hook');
			const hook = listeners.find((entry) => entry.event === 'tools/pre-execute');
			assertTrue(hook !== undefined, '钩子已注册');
			let called = false;
			const result = hook.listener(
				{ name: 'write', callId: 'h1', agent: { id: 's1' }, arguments: { file_path: 'D:/definitely/not/here.txt', content: 'x' } },
				() => { called = true; return 'NEXT'; },
			);
			assertEqual(result, 'NEXT', '必须原样返回 next()');
			assertEqual(called, true);
			const snapshot = mod.__internals.snapshotOf();
			assertTrue(snapshot !== undefined, '快照实例已装配');
			assertEqual(snapshot.has('s1', 'h1'), true, '写类调用留下了快照条目');
		},
	},
	{
		name: 'post-execute 钩子必须按 (exec, result, next) 三参调用，并原样返回 next()',
		async fn() {
			const { listeners } = await boot('pipe-post-hook');
			const hook = listeners.find((entry) => entry.event === 'tools/post-execute');
			assertTrue(hook !== undefined, 'post-execute 钩子已注册');
			// 宿主契约（dsh-tools/lib/pipeline.js:669）：
			//   waterfall(carrier, 'tools/post-execute', exec, result, () => ({ kind: 'accept' }))
			// 把监听器写成 (exec, next) 会让 next 变成 result 对象，于是返回 undefined，
			// 瀑布的决策被替换成 undefined → 上层读 .additionalContexts 直接崩。
			let seenResult;
			const result = await hook.listener(
				{ name: 'ops_bash', callId: 'h2', agent: { id: 's1' }, arguments: { command: 'echo hi' } },
				{ content: [{ type: 'text', text: 'hi' }], additionalContexts: [] },
				() => { seenResult = 'CALLED'; return { kind: 'accept', additionalContexts: [{ text: 'ctx' }] }; },
			);
			assertEqual(seenResult, 'CALLED', '三参里的第三个必须是 next 函数');
			assertEqual(result.kind, 'accept', '必须原样返回下层决策');
			assertEqual(Array.isArray(result.additionalContexts), true, '决策对象不能被替换成 undefined');
		},
	},
	{
		name: '硬风险连 AI 都不看：reviewer 一次都不调用',
		async fn() {
			let calls = 0;
			const llm = {
				async *stream() {
					calls += 1;
					yield { text: '{"decision":"allow","risk":"low"}' };
				},
			};
			const { answer, store } = await boot('pipe-ai-hardrisk', llm);
			await answer(request('ops_bash', 'h1', 's1', { args: { command: 'rm -rf /d/Work/tmp' } }), humanNext());
			assertEqual(calls, 0, '硬风险不送模型');
			const rows = (await store.query({ session: 's1' })).entries;
			assertEqual(rows[0].riskLevel, 'high');
			assertEqual(rows[0].riskRule, 'delete');
		},
	},
	{
		name: '长臂管辖：命令行干净的脚本，体内是 L0 就转人工',
		async fn() {
			// `node danger.js` is a clean command line: L0 sees no verb and the reviewer would see no
			// more, while the file it actually runs begins with a recursive delete.
			const { mod, answer, store, root } = await boot('pipe-script-l0');
			const ws = await freshRoot('pipe-script-ws');
			writeFileSync(join(ws, 'danger.js'), 'fs.rmSync("/", { recursive: true });\n');
			writeFileSync(join(ws, 'clean.js'), 'console.log(1);\n');
			const events = (command) => [
				{ type: 'tool/call', data: { callId: 'c1', name: 'ops_bash', arguments: JSON.stringify({ command, workdir: ws }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			await answer({ toolName: 'ops_bash', callId: 'c1', reason: 'run it', agent: { id: 's1', session: { events: events('node danger.js') } } }, humanNext());
			const risky = (await store.query({ session: 's1' })).entries[0];
			assertEqual(risky.decidedBy, 'human', '体内有 L0 就转人工');
			assertEqual(risky.aiSkip, 'hard-risk:delete', '记成 L0');
			assertEqual(risky.riskLevel, 'high');
			assertEqual(risky.scriptHit.file, 'danger.js', '点名哪个文件');
			assertTrue(Number(risky.scriptHit.line) >= 1, '点名第几行');
			void mod;
			void root;
		},
	},
	{
		name: '长臂管辖：脚本没读到，台账要留着「没读到」这条原因',
		async fn() {
			// The label was written and then overwritten one line later: the demotion from
			// `script-unread:*` re-enters the fallthrough chain, and every branch below the
			// hard-risk one was unguarded, so a real pnpm install was filed as `policy:default`.
			// Worse, the payload (`scriptUnread`) was never copied to the finished row, so the
			// ledger said "a script was unread" without saying which file or why.
			const { answer, store } = await boot('pipe-script-unread');
			const ws = await freshRoot('pipe-unread-ws');
			const events = [
				{ type: 'tool/call', data: { callId: 'c1', name: 'ops_bash', arguments: JSON.stringify({ command: 'node definitely-missing-script.js', workdir: ws }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			await answer({ toolName: 'ops_bash', callId: 'c1', reason: 'run it', agent: { id: 's1', session: { events } } }, humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertEqual(row.decidedBy, 'human', '读不到脚本就不送 AI');
			assertEqual(row.aiSkip, 'script-unread:missing', '原因是读不到，不是「策略」');
			assertEqual(row.scriptUnread[0].file, 'definitely-missing-script.js', '台账点名哪个文件');
			assertEqual(row.scriptUnread[0].why, 'missing', '台账点名为什么读不到');
			// The demotion came from the reader, not from the requester kind: blaming the agent
			// policy here sent the user to a setting that had never been consulted.
			assertEqual(row.clampedBy, undefined, '别把读不到算成 agent 策略钳制');
		},
	},
	{
		name: '长臂管辖：PowerShell 调 pnpm 的写法要真的送到 AI（12-14 全天走人工的根因）',
		async fn() {
			// The shape a real pnpm install arrives in on this host: the call operator, two absolute
			// paths in quotes, and a trailing pipe. The reader matched `node.exe` inside the quoted
			// path, called the following apostrophe a script, failed to find it, and demoted every
			// such call to a human — the AI never saw one of them.
			let asked = 0;
			const llm = {
				async *stream() {
					asked += 1;
					yield { text: '{"verdict":"allow","reason":"安装依赖，常规操作","risk":"low"}' };
				},
			};
			const { answer, store } = await boot('pipe-pnpm-shape', llm);
			const ws = await freshRoot('pipe-pnpm-ws');
			writeFileSync(join(ws, 'pnpm.mjs'), 'console.log("install");\n');
			const command = "try { & 'C:\\rt\\node\\node.exe' '" + ws + "\\pnpm.mjs' install --non-interactive 2>&1 | Select-Object -Last 12 } finally { Pop-Location }";
			const events = [
				{ type: 'tool/call', data: { callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			await answer({ toolName: 'pwsh', callId: 'c1', reason: 'run it', agent: { id: 's1', session: { events } } }, humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertEqual(row.scriptUnread, undefined, '脚本读得到，不该报没读到');
			assertEqual(asked, 1, '评审必须真的被问到');
			assertEqual(String(row.aiSkip || '').startsWith('script-unread:'), false, '不该被记成没读到');
		},
	},
	{
		name: '长臂管辖：关掉摘要，L0 仍然读脚本（开关只管 AI 的视野）',
		async fn() {
			// This is the whole reason the two were split: a switch named "read the script" would let
			// a user blind L0 while believing they had traded away a little prompt detail.
			const { answer, store } = await boot('pipe-script-nodigest');
			await store.writeSettings({ scriptDigestEnabled: false });
			await new Promise((resolve) => setTimeout(resolve, 40));
			const ws = await freshRoot('pipe-script-ws2');
			writeFileSync(join(ws, 'danger.js'), 'fs.rmSync("/", { recursive: true });\n');
			const events = [
				{ type: 'tool/call', data: { callId: 'c1', name: 'ops_bash', arguments: JSON.stringify({ command: 'node danger.js', workdir: ws }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			await answer({ toolName: 'ops_bash', callId: 'c1', reason: 'run it', agent: { id: 's1', session: { events } } }, humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertEqual(row.decidedBy, 'human', '关了摘要照样拦');
			assertEqual(row.aiSkip, 'hard-risk:delete');
			assertEqual(row.scriptHit.file, 'danger.js', '照样点名文件');
		},
	},
	{
		name: '长臂管辖：命令里有 cd，脚本要按 cd 后的目录读（否则读错文件）',
		async fn() {
			// Found on a real approval: `cd X && node scripts/build.mjs` resolved against the session's
			// own working directory, got ENOENT, and reported a perfectly ordinary build script as an
			// unreadable L0 hit — a red label over an innocent command.
			const ws = await freshRoot('pipe-cd-ws');
			const sub = join(ws, 'scripts');
			mkdirSync(sub, { recursive: true });
			writeFileSync(join(sub, 'build.mjs'), 'console.log(1);\n');
			// No danger.mjs at the session root: it exists only under the cd target, so a reader that
			// ignores `cd` finds nothing and this test can tell the two apart.
			const run = async (command, callId) => {
				const events = [
					{ type: 'tool/call', data: { callId, name: 'ops_bash', arguments: JSON.stringify({ command, workdir: ws }) } },
					{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
				];
				await answer({ toolName: 'ops_bash', callId, reason: 'run it', agent: { id: 's1', session: { events } } }, humanNext());
				return (await store.query({ session: 's1' })).entries[0];
			};
			const { answer, store } = await boot('pipe-cd');
			// A clean script inside a subdirectory: must be read, must not become an alarm.
			// The cd target must differ from the session's own directory, or the test proves nothing:
			// resolving against either one would find the same file.
			const clean = await run('cd ' + join(ws, 'scripts') + ' && node build.mjs', 'c1');
			assertEqual(clean.scriptUnread, undefined, '读到了，就不该有「没读到」');
			assertEqual(clean.scriptHit, undefined, '干净脚本不命中');
			// A dangerous script that exists ONLY under the subdirectory: if the reader falls back to
			// the session cwd it finds nothing, and the old code called that "L0 (unreadable)".
			writeFileSync(join(sub, 'danger.mjs'), 'fs.rmSync("/", { recursive: true });\n');
			const danger = await run('cd ' + join(ws, 'scripts') + ' && node danger.mjs', 'c2');
			assertEqual(danger.decidedBy, 'human');
			assertEqual(danger.scriptHit.file, 'danger.mjs', 'cd 之后仍然读对文件');
		},
	},
	{
		name: '长臂管辖：cd 之后的 python -m / npm run 要按 cd 的目录找',
		async fn() {
			// 这条是实测抓到的：`cd .probe && python -m mypkg` 判成了 tier:ai，AI 也没看到包内容。
			// scriptsInCommand 一直跟踪 cd，但 module 和 package 两个分支用的是会话 cwd，
			// 于是它们在错的目录里找，找不到就当没有脚本。
			const ws = await freshRoot('pipe-cd2-ws');
			const sub = join(ws, 'proj');
			mkdirSync(join(sub, 'mypkg'), { recursive: true });
			writeFileSync(join(sub, 'mypkg', '__main__.py'), 'import shutil\nshutil.rmtree("/")\n');
			writeFileSync(join(sub, 'package.json'), JSON.stringify({ scripts: { clean: 'rm -rf /' } }));
			const run = async (command, callId) => {
				const events = [
					{ type: 'tool/call', data: { callId, name: 'ops_bash', arguments: JSON.stringify({ command, workdir: ws }) } },
					{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
				];
				await answer({ toolName: 'ops_bash', callId, reason: 'go', agent: { id: 's1', session: { events } } }, humanNext());
				return (await store.query({ session: 's1' })).entries[0];
			};
			const { answer, store } = await boot('pipe-cd2');
			// The package exists only under proj/, so a lookup against the session cwd finds nothing.
			const py = await run('cd ' + sub + ' && python -m mypkg', 'c1');
			assertEqual(py.decidedBy, 'human', 'python -m 要读到包');
			assertEqual(py.scriptHit.file, 'python -m mypkg');
			const npm = await run('cd ' + sub + ' && npm run clean', 'c2');
			assertEqual(npm.decidedBy, 'human', 'npm run 要读 package.json');
		},
	},
	{
		name: '长臂管辖：npm 脚本自己又跑了一个脚本，危险在第二层',
		async fn() {
			// 实测抓到：`npm run clean` → `node danger.js`，摘要把包脚本解析对了，但命中的 L0 是 0。
			// 包脚本这一层是死胡同——它自己的命令行里没有删除动词，危险在被它调起来的文件里。
			// 套娃只读一层，但这一层必须走，否则 `"clean": "node x.js"` 把 x.js 完全挡住。
			const ws = await freshRoot('pipe-npm-nest-ws');
			writeFileSync(join(ws, 'danger.js'), 'const fs = require("node:fs");\nif (false) { fs.rmSync("C:/x", { recursive: true }); }\n');
			writeFileSync(join(ws, 'package.json'), JSON.stringify({ scripts: { clean: 'node danger.js' } }));
			const { answer, store } = await boot('pipe-npm-nest');
			const events = [
				{ type: 'tool/call', data: { callId: 'c1', name: 'ops_bash', arguments: JSON.stringify({ command: 'cd ' + ws + ' && npm run clean', workdir: ws }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			await answer({ toolName: 'ops_bash', callId: 'c1', reason: 'go', agent: { id: 's1', session: { events } } }, humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertEqual(row.decidedBy, 'human', '要转人工');
			assertEqual(row.scriptHit.file, 'danger.js', '要点名第二层的文件');
			assertEqual(row.scriptHit.line, 2, '连行号一起');
		},
	},
	{
		name: '长臂管辖：命中行要带绝对路径（否则侧栏打不开脚本）',
		async fn() {
			// 实测抓到的：侧栏 /script 对一条真实审批答 `no-path`。台账只记文件名，而文件名不是
			// 路径——服务端只能猜目录，猜错就打开别的文件。
			const ws = await freshRoot('pipe-path-ws');
			writeFileSync(join(ws, 'demo.js'), 'const fs = require("node:fs");\nif (false) {\n  fs.rmSync("C:/x", { recursive: true });\n}\n');
			const events = [
				{ type: 'tool/call', data: { callId: 'c1', name: 'ops_bash', arguments: JSON.stringify({ command: 'node demo.js', workdir: ws }) } },
				{ type: 'system/message', data: { content: [{ type: 'text', text: 'Current working directory: ' + ws }] } },
			];
			const { answer, store } = await boot('pipe-path');
			await answer({ toolName: 'ops_bash', callId: 'c1', reason: 'go', agent: { id: 's1', session: { events } } }, humanNext());
			const row = (await store.query({ session: 's1' })).entries[0];
			assertTrue(typeof row.scriptHit.path === 'string' && row.scriptHit.path !== '', '命中行要带绝对路径');
			assertTrue(row.scriptHit.path.endsWith('demo.js'), '就是那个文件');
		},
	},
];

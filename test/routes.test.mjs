import { assertEqual, assertTrue, callRoute, freshRoot } from './helpers.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTrusted } from '../src/routes.js';
import { createStore } from '../src/store.js';
import { createRoutes, ROUTES } from '../src/routes.js';

async function harness(name, extra = {}) {
	const store = createStore({ root: await freshRoot(name) });
	const routes = createRoutes({
		store,
		version: '9.9.9',
		settings: () => store.settingsSnapshot(),
		pendingView: () => [{ id: 'p1', sessionId: 's1', toolName: 'write' }],
		answererState: () => ({ registered: true, counters: { asked: 1 } }),
		...extra,
	});
	const byPath = new Map(routes.map((route) => [route.path, route.handler]));
	return { store, byPath };
}

const row = (over) => Object.assign({ id: 'r', ts: Date.now(), sessionId: 's1', toolName: 'ops_bash', outcome: 'allowed-once', decidedBy: 'human' }, over);

export const cases = [
	{
		name: '看脚本：还没决定的那一行也能打开它自己要跑的脚本',
		async fn() {
			const root = await freshRoot('routes-script-pending');
			// A real file on disk: the viewer reads it now rather than replaying a copy.
			const script = join(root, 'build.mjs');
			writeFileSync(script, 'const a = 1;\nrmSync(target);\n', 'utf8');
			const store = createStore({ root });
			const routes = createRoutes({
				store,
				version: '9.9.9',
				settings: () => store.settingsSnapshot(),
				// Still waiting: never recorded, which is exactly the state the card is in when the
				// human clicks the icon.
				pendingView: () => [{
					id: 'p9',
					sessionId: 's1',
					toolName: 'ops_bash',
					runsScript: true,
					scriptDigest: 'script contents (build.mjs, 2 lines, 0 KB):',
				}],
				workspaceOf: () => root,
			});
			const byPath = new Map(routes.map((route) => [route.path, route.handler]));
			const out = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=p9' });
			assertEqual(out.json.ok, true, '待决行必须能打开，否则图标点了就是「读取失败（no-row）」');
			assertTrue(out.json.text.indexOf('rmSync') > 0, '读到的必须是真文件内容');
			assertTrue(String(out.json.file).endsWith('build.mjs'), '文件名照台账回填');
			// Another session's pending row is not this session's business.
			const other = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s2&id=p9' });
			assertEqual(other.json.reason, 'no-row', '别的会话的待决行不给看');
		},
	},
	{
		name: '判定回放：/prompt 用台账行重算报文，未留存的段落只报字符数',
		async fn() {
			const { store, byPath } = await harness('routes-prompt');
			await store.record({
				id: 'p1',
				ts: Date.now(),
				sessionId: 's1',
				toolName: 'ops_bash',
				outcome: 'allowed-once',
				decidedBy: 'ai',
				aiSource: 'ai',
				aiModel: 'raccoon/sn-test',
				argsSummary: 'pnpm test',
				argsText: JSON.stringify({ command: 'pnpm test', description: 'run tests' }),
				reason: 'escalate sandbox to workspace-write: ops_bash run tests',
				reqMode: 'workspace-write',
				envChars: 83,
				ctxChars: 420,
				ctxRedactions: 2,
			});
			const out = await callRoute(byPath.get(ROUTES.prompt), { url: ROUTES.prompt + '?session=s1&id=p1' });
			assertEqual(out.status, 200);
			assertEqual(out.json.ok, true, '这一行必须能读出来');
			assertTrue(out.json.user.indexOf('tool: ops_bash') === 0, '首行永远是工具名');
			assertTrue(out.json.user.indexOf('requested permission: workspace-write') > 0, '权限单列一行');
			assertTrue(out.json.user.indexOf('arguments summary: pnpm test') > 0, '参数摘要照台账回填');
			assertTrue(out.json.user.indexOf('argument keys:') < 0, '工具 schema 没留存，就不该凭空写一行');
			assertTrue(out.json.system.length > 100, '系统提示要真的渲染出来');
			const kinds = out.json.missing.map((item) => item.kind).sort().join(',');
			assertEqual(kinds, 'approvals,brief,context,environment', '环境/上下文/工具说明/既有批准数都没留存');
			assertTrue(out.json.user.indexOf('prior human approvals') < 0, '没有的数不印成 0');
			const env = out.json.missing.find((item) => item.kind === 'environment');
			assertEqual(env.chars, 83, '字符数照台账回填');
			const bad = await callRoute(byPath.get(ROUTES.prompt), { url: ROUTES.prompt + '?session=s1&id=nope' });
			assertEqual(bad.json.ok, false, '找不到行时 ok:false，不是 500');
			assertEqual(bad.json.reason, 'no-row');
		},
	},
	{
		name: '写围栏：配了 proof 以后，同源 Origin 也绕不过 cookie',
		async fn() {
			const base = { host: '127.0.0.1:12345' };
			const proof = { cookie: 'dsh-auth' };
			const bare = { headers: { ...base, origin: 'http://127.0.0.1:12345' } };
			// 实测教训：部署里配上 writeProofCookie 之后，带 Origin 的 curl 仍然 200——
			// 因为 Origin 分支在 proof 之前就 return 了。任何本机进程都能加这个头。
			assertEqual(isTrusted(bare, { mode: 'write', proof }), false, '只有同源 Origin 不足以写');
			assertEqual(isTrusted({ headers: { ...base, origin: 'http://127.0.0.1:12345', cookie: 'dsh-auth-abc=1' } }, { mode: 'write', proof }), true, '面板带 cookie 才放行');
			assertEqual(isTrusted({ headers: { ...base, cookie: 'dsh-auth-abc=1' } }, { mode: 'write', proof }), true, '无 Origin 但有 cookie 放行（桌面壳不带 Origin）');
			assertEqual(isTrusted(bare, { mode: 'read', proof }), true, '读不拦：EventSource 两者都不带');
			assertEqual(isTrusted(bare, { mode: 'write' }), true, '没配 proof 的部署行为不变');
		},
	},
	{
		name: '同源围栏：默认放行裸客户端，strictOrigin 才收严',
		async fn() {
			const base = { host: '127.0.0.1:12345' };
			assertEqual(isTrusted({ headers: { ...base, origin: 'http://127.0.0.1:12345' } }), true, '同源 Origin 放行');
			assertEqual(isTrusted({ headers: { ...base, origin: 'dsh-app://local' } }), true, '桌面壳协议放行');
			assertEqual(isTrusted({ headers: { ...base, origin: 'http://evil.example' } }), false, '别的源不放行');
			assertEqual(isTrusted({ headers: { host: '10.0.0.5:12345' } }), false, '非回环直接拒绝');
			// 默认模式：桌面壳既不发 Origin 也不发 Sec-Fetch-Site，所以没有 Origin 时放行（0.4.x 行为）。
			assertEqual(isTrusted({ headers: { ...base } }), true, '默认放行无 Origin 的请求（否则面板会全 403）');
			// strictOrigin：只接受浏览器上下文
			assertEqual(isTrusted({ headers: { ...base, 'sec-fetch-site': 'same-origin' } }, { strictOrigin: true }), true, '浏览器上下文放行');
			assertEqual(isTrusted({ headers: { ...base } }, { strictOrigin: true }), false, '裸客户端被拒');
			assertEqual(isTrusted({ headers: { ...base, 'sec-fetch-site': 'cross-site' } }, { strictOrigin: true }), false, '跨站被拒');
		},
	},
	{
		name: '写围栏：proof 为空时行为与现在逐字一致，指定 cookie 后只挡写方法',
		async fn() {
			const base = { host: '127.0.0.1:12345' };
			const off = { cookie: '', header: '' };
			// 未指定 proof = 关：读和写都放行（今天的行为）
			assertEqual(isTrusted({ headers: { ...base } }, { mode: 'write', proof: off }), true, 'proof 为空时写放行');
			assertEqual(isTrusted({ headers: { ...base } }, { mode: 'read', proof: off }), true, 'proof 为空时读放行');
			// 指定 cookie 后：写必须带、读不必带
			const proof = { cookie: 'dsh-auth', header: '' };
			assertEqual(isTrusted({ headers: { ...base } }, { mode: 'write', proof }), false, '写：没有 cookie 拒绝');
			assertEqual(isTrusted({ headers: { ...base, cookie: 'other=1' } }, { mode: 'write', proof }), false, '写：别的 cookie 不算');
			assertEqual(isTrusted({ headers: { ...base, cookie: 'dsh-auth=abc; other=1' } }, { mode: 'write', proof }), true, '写：带对 cookie 放行');
			// 宿主的 cookie 名带每实例随机后缀，所以按前缀认（实测 dsh-auth-<random>）
			assertEqual(isTrusted({ headers: { ...base, cookie: 'dsh-auth-ND41oPpTux0zw=1' } }, { mode: 'write', proof }), true, '写：带后缀的 cookie 也认');
			assertEqual(isTrusted({ headers: { ...base, cookie: 'xdsh-auth=1' } }, { mode: 'write', proof }), false, '写：只认同名前缀，不吃 xdsh-auth');
			assertEqual(isTrusted({ headers: { ...base } }, { mode: 'read', proof }), true, '读：不带也放行（EventSource 依赖这条）');
			// header 形式同理
			const headerProof = { cookie: '', header: 'x-dsh-panel' };
			assertEqual(isTrusted({ headers: { ...base } }, { mode: 'write', proof: headerProof }), false, '写：没有 header 拒绝');
			assertEqual(isTrusted({ headers: { ...base, 'x-dsh-panel': '1' } }, { mode: 'write', proof: headerProof }), true, '写：带 header 放行');
		},
	},
	{
		name: '探针：记录 header 名与 cookie 名，绝不记录值；行数有上限',
		async fn() {
			const { mkdtemp } = await import('node:fs/promises');
			const { tmpdir } = await import('node:os');
			const { join } = await import('node:path');
			const { readFile } = await import('node:fs/promises');
			const dir = await mkdtemp(join(tmpdir(), 'rh-probe-'));
			const file = join(dir, 'http-probe.log');
			const { createProbe } = await import('../src/routes.js');
			const probe = createProbe(file);
			probe.note({ method: 'POST', url: '/x', headers: { host: '127.0.0.1:1', cookie: 'dsh-auth=SECRET; b=2', 'user-agent': 'UA' } }, { mode: 'write' });
			probe.note({ method: 'POST', url: '/probe', headers: {} }, { source: 'client', report: { origin: 'http://127.0.0.1:1', cookieNames: ['dsh-auth'], globals: [] } });
			await new Promise((resolve) => setTimeout(resolve, 60));
			const text = await readFile(file, 'utf8');
			assertTrue(text.includes('dsh-auth'), '记录了 cookie 名');
			assertTrue(text.includes('SECRET') === false, '绝不记录 cookie 值');
			assertTrue(text.includes('"source":"client"'), '记录了面板自报');
			assertTrue(text.split('\n').filter((line) => line.startsWith('{')).length === 2, '两行记录');
		},
	},
	{
		name: 'health：版本、answerer、pending 与 settings 都在',
		async fn() {
			const { byPath } = await harness('routes-health');
			const res = await callRoute(byPath.get(ROUTES.health), { url: ROUTES.health });
			assertEqual(res.status, 200);
			assertEqual(res.json.version, '9.9.9');
			assertEqual(res.json.answerer.registered, true);
			assertEqual(res.json.pending, 1);
			assertEqual(res.json.settings.threshold, 3);
		},
	},
	{
		name: '围栏：非回环 Host / 跨源 Origin 一律 403',
		async fn() {
			const { byPath } = await harness('routes-fence');
			const badHost = await callRoute(byPath.get(ROUTES.entries), { url: ROUTES.entries, headers: { host: '10.0.0.5:1234' } });
			assertEqual(badHost.status, 403);
			const badOrigin = await callRoute(byPath.get(ROUTES.entries), { url: ROUTES.entries, headers: { origin: 'http://evil.example' } });
			assertEqual(badOrigin.status, 403);
			const appOrigin = await callRoute(byPath.get(ROUTES.entries), { url: ROUTES.entries, headers: { origin: 'dsh-app://app' } });
			assertEqual(appOrigin.status, 200, 'desktop 的 dsh-app:// 例外放行');
		},
	},
	{
		name: '方法门：entries 只读',
		async fn() {
			const { byPath } = await harness('routes-method');
			const res = await callRoute(byPath.get(ROUTES.entries), { method: 'POST', url: ROUTES.entries });
			assertEqual(res.status, 405);
		},
	},
	{
		name: 'entries/stats：透传 store 口径',
		async fn() {
			const { store, byPath } = await harness('routes-entries');
			await store.record(row({ id: 'a', sessionId: 's1' }));
			await store.record(row({ id: 'b', sessionId: 's2' }));
			const entries = await callRoute(byPath.get(ROUTES.entries), { url: ROUTES.entries + '?session=s1' });
			assertEqual(entries.json.entries.length, 1);
			const stats = await callRoute(byPath.get(ROUTES.stats), { url: ROUTES.stats + '?session=s1' });
			assertEqual(stats.json.total, 1);
		},
	},
	{
		name: 'config：默认值、POST 夹紧并持久化',
		async fn() {
			const { byPath } = await harness('routes-config');
			const before = await callRoute(byPath.get(ROUTES.config), { url: ROUTES.config });
			assertEqual(before.json.aiEnabled, true);
			assertEqual(before.json.clearEnabled, false);
			assertEqual(before.json.toastEnabled, true);
			const after = await callRoute(byPath.get(ROUTES.config), { method: 'POST', url: ROUTES.config, body: { threshold: 9, agentPolicy: { subagent: 'off' } } });
			assertEqual(after.json.threshold, 5, '超范围被夹紧');
			assertEqual(after.json.agentPolicy.subagent, 'off');
			const reread = await callRoute(byPath.get(ROUTES.config), { url: ROUTES.config });
			assertEqual(reread.json.agentPolicy.subagent, 'off', '写进去了');
		},
	},
	{
		name: 'clear：开关关着回 403，开着按会话清',
		async fn() {
			const { store, byPath } = await harness('routes-clear');
			await store.record(row({ id: 'a', sessionId: 's1' }));
			const off = await callRoute(byPath.get(ROUTES.clear), { method: 'POST', url: ROUTES.clear, body: { session: 's1' } });
			assertEqual(off.status, 403, '藏按钮不是防线，路由自己拦');
			await store.writeSettings({ clearEnabled: true });
			const noSession = await callRoute(byPath.get(ROUTES.clear), { method: 'POST', url: ROUTES.clear, body: {} });
			assertEqual(noSession.status, 400, '必须带 session');
			const ok = await callRoute(byPath.get(ROUTES.clear), { method: 'POST', url: ROUTES.clear, body: { session: 's1' } });
			assertEqual(ok.status, 200);
			assertEqual(ok.json.cleared, 1);
		},
	},
	{
		name: 'memory：GET 列表、POST remove / clear',
		async fn() {
			const { store, byPath } = await harness('routes-memory');
			await store.memoryBump({ sessionId: 's1', fingerprint: 'fp1', toolName: 'ops_bash', summary: 'npm test' });
			await store.memoryBump({ sessionId: 's2', fingerprint: 'fp2', toolName: 'write', summary: 'x' });
			const list = await callRoute(byPath.get(ROUTES.memory), { url: ROUTES.memory + '?session=s1' });
			assertEqual(list.json.entries.length, 1);
			assertEqual(list.json.threshold, 3);
			const removed = await callRoute(byPath.get(ROUTES.memory), { method: 'POST', url: ROUTES.memory, body: { op: 'remove', session: 's1', fingerprint: 'fp1' } });
			assertEqual(removed.json.removed, 1);
			const cleared = await callRoute(byPath.get(ROUTES.memory), { method: 'POST', url: ROUTES.memory, body: { op: 'clear', session: 's2' } });
			assertEqual(cleared.json.removed, 1);
			const bad = await callRoute(byPath.get(ROUTES.memory), { method: 'POST', url: ROUTES.memory, body: { op: 'nope', session: 's1' } });
			assertEqual(bad.status, 400);
		},
	},
	{
		name: 'export：CSV 下载头和 BOM；all 范围受设置约束',
		async fn() {
			const { store, byPath } = await harness('routes-export');
			await store.record(row({ id: 'a', sessionId: 's1', argsSummary: 'echo hi' }));
			const csv = await callRoute(byPath.get(ROUTES.export), { url: ROUTES.export + '?session=s1&format=csv' });
			assertEqual(csv.status, 200);
			assertTrue(csv.text.startsWith('\uFEFF'), 'BOM');
			assertTrue(String(csv.headers['content-disposition']).indexOf('attachment') === 0, '下载头');
			assertTrue(csv.text.indexOf('echo hi') > 0, '内容带摘要');
			const missing = await callRoute(byPath.get(ROUTES.export), { url: ROUTES.export });
			assertEqual(missing.status, 400, 'session 范围必须给 session');
			const blocked = await callRoute(byPath.get(ROUTES.export), { url: ROUTES.export + '?scope=all&format=json' });
			assertEqual(blocked.status, 403, '范围开关没打开就不许导全部');
			await store.writeSettings({ exportScope: 'all' });
			const all = await callRoute(byPath.get(ROUTES.export), { url: ROUTES.export + '?scope=all&format=json' });
			assertEqual(all.status, 200);
			assertEqual(all.json.rows.length, 1);
		},
	},
	{
		name: 'models：没有 modelCatalog 时回空壳，仍然 200',
		async fn() {
			const { byPath } = await harness('routes-models-empty');
			const res = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models });
			assertEqual(res.status, 200);
			assertEqual(res.json.providers.length, 0);
			assertEqual(res.json.observed.length, 0);
			assertEqual(res.json.models.length, 0);
			assertEqual(res.json.current, null);
			assertEqual(res.json.errors.length, 0);
			assertEqual(res.json.fetchedAt, 0);
		},
	},
	{
		name: 'models：透传 providers/observed/current，models 是 observed 的别名',
		async fn() {
			const seen = [];
			const { byPath } = await harness('routes-models-shape', {
				modelCatalog: async (session, opts) => {
					seen.push({ session, opts });
					return {
						providers: [
							{ id: 'raccoon', name: 'Raccoon', models: [{ id: 'sn-flash', name: 'Flash' }, { provider: 'raccoon', id: 'sn-pro' }] },
							{ id: 'deepseek', models: [] },
						],
						observed: ['raccoon/sn-flash'],
						models: ['ignored'],
						current: { provider: 'raccoon', model: 'sn-flash' },
						errors: [{ provider: 'slow', code: 'timeout' }],
						fetchedAt: 1762000000000,
					};
				},
			});
			const res = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(res.status, 200);
			assertEqual(res.json.providers.length, 2);
			assertEqual(res.json.providers[0].name, 'Raccoon');
			assertEqual(res.json.providers[0].models.map((model) => model.id).join(','), 'sn-flash,sn-pro');
			assertEqual(res.json.providers[0].models[1].name, 'sn-pro', 'model name 空回退 id');
			assertEqual(res.json.providers[1].name, 'deepseek', 'provider name 空回退 id');
			assertEqual(res.json.observed.join(','), 'raccoon/sn-flash');
			assertEqual(res.json.models.join(','), res.json.observed.join(','), 'models 与 observed 同源');
			assertEqual(res.json.current.provider, 'raccoon');
			assertEqual(res.json.current.model, 'sn-flash');
			assertEqual(res.json.errors[0].code, 'timeout');
			assertEqual(res.json.fetchedAt, 1762000000000);
			assertEqual(seen[0].session, 's1', 'session 原样交给 catalog');
			assertEqual(seen[0].opts.refresh, false);
		},
	},
	{
		name: 'models：next 按本会话 pin 算下一次车道，current 仍是真实车道',
		async fn() {
			const { store, byPath } = await harness('routes-models-next', {
				modelCatalog: async () => ({
					providers: [{ id: 'raccoon', models: [] }, { id: 'deepseek', models: [] }],
					observed: ['raccoon/sn-flash'],
					current: { provider: 'raccoon', model: 'sn-flash' },
					errors: [],
					fetchedAt: 7,
				}),
			});
			const before = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(before.json.next.provider, 'raccoon', '没 pin 时就是会话车道');
			assertEqual(before.json.next.model, 'sn-flash');
			assertEqual(before.json.lastApproval, null, '没有任何审批记录时 lastApproval 必须是 null');
			await store.writeSettings({ reviewerModel: 'deepseek/d-chat' });
			const global = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(global.json.next.provider, 'deepseek', '全局 pin 生效');
			await store.writeSettings({ reviewerModelLocal: { s1: 'raccoon/sn-pro' } });
			const local = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(local.json.next.provider, 'raccoon');
			assertEqual(local.json.next.model, 'sn-pro', '本会话 pin 盖过全局');
			assertEqual(local.json.current.model, 'sn-flash', 'current 仍是会话真实车道');
			await store.record(row({ id: 'm1', sessionId: 's1', routeModel: 'raccoon/sn-flash' }));
			const withRow = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(withRow.json.lastApproval, 'raccoon/sn-flash', '上次审批来自台账行，不是会话车道');
			const other = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s2' });
			assertEqual(other.json.next.provider, 'deepseek', '别的会话不受此 pin 影响');
			await store.writeSettings({ reviewerModelLocal: { s1: '' } });
			const follow = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1' });
			assertEqual(follow.json.next.model, 'sn-flash', '空串=跟随本会话车道，不是全局 pin');
		},
	},
	{
		name: 'config：reviewerModelLocal 能写能读，空串键保留',
		async fn() {
			const { byPath } = await harness('routes-config-local');
			const before = await callRoute(byPath.get(ROUTES.config), { url: ROUTES.config });
			assertEqual(JSON.stringify(before.json.reviewerModelLocal), '{}', '默认是空对象');
			const after = await callRoute(byPath.get(ROUTES.config), {
				method: 'POST',
				url: ROUTES.config,
				body: { reviewerModelLocal: { s1: 'raccoon/sn-flash', s2: '' } },
			});
			assertEqual(after.json.reviewerModelLocal.s1, 'raccoon/sn-flash');
			assertEqual(after.json.reviewerModelLocal.s2, '');
			assertTrue(Object.prototype.hasOwnProperty.call(after.json.reviewerModelLocal, 's2'), '键存在本身就是语义');
			const reread = await callRoute(byPath.get(ROUTES.config), { url: ROUTES.config });
			assertTrue(Object.prototype.hasOwnProperty.call(reread.json.reviewerModelLocal, 's2'), '读回来还在');
			assertEqual(reread.json.reviewerModelLocal.s1, 'raccoon/sn-flash');
		},
	},
	{
		name: 'models：?session= 与 ?refresh=1 交给 catalog，抛错也不 500',
		async fn() {
			const seen = [];
			const { byPath } = await harness('routes-models-refresh', {
				modelCatalog: async (session, opts) => {
					seen.push({ session, opts });
					return { providers: [], observed: ['raccoon/x'], current: null, errors: [], fetchedAt: 5 };
				},
			});
			const res = await callRoute(byPath.get(ROUTES.models), { url: ROUTES.models + '?session=s1&refresh=1' });
			assertEqual(res.status, 200);
			assertEqual(seen[0].session, 's1');
			assertEqual(seen[0].opts.refresh, true, 'refresh=1 变成布尔');
			assertEqual(res.json.observed.join(','), 'raccoon/x');
			const thrown = await harness('routes-models-throw', {
				modelCatalog: async () => {
					throw new Error('boom');
				},
			});
			const bad = await callRoute(thrown.byPath.get(ROUTES.models), { url: ROUTES.models });
			assertEqual(bad.status, 200, 'catalog 抛错也不 500');
			assertEqual(bad.json.providers.length, 0);
			assertEqual(bad.json.fetchedAt, 0);
		},
	},
	{
		name: '/script：读盘显示内容，并标明这是现在的内容',
		async fn() {
			// 侧栏要显示「准备运行的那份」。台账只存摘要和命中行，所以内容只能现在读盘——
			// 文件可能已经改过，行号可能对不上，对不上就必须自己按原文找回。
			const ws = await freshRoot('route-script-ws');
			writeFileSync(join(ws, 'danger.js'), 'const a = 1;\nconst b = 2;\nfs.rmSync("/x");\n');
			const { store, byPath } = await harness('routes-script');
			await store.record(row({ id: 's1x', workspace: ws, scriptHit: { file: 'danger.js', line: 3, rule: 'delete', text: 'fs.rmSync("/x");' } }));
			const out = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=s1x' });
			assertEqual(out.json.ok, true, '读到了');
			assertEqual(out.json.line, 3, '行号对得上就用它');
			assertEqual(out.json.stale, true, '必须标明这是现在的内容');
			assertEqual(out.json.text.indexOf('fs.rmSync') > 0, true, '正文在里面');
		},
	},	{
		name: '/script：台账行带的是 cwd 不是 workspace，照样要能定位到文件',
		async fn() {
			// 真实台账里 28 条跑过脚本的行，有 20 条没有绝对 scriptHit.path，只能靠目录 + 文件名
			// 拼出来；而这些行带的是 `cwd`。只认 `workspace` 的话，那 20 条全是 no-path。
			const ws = await freshRoot('route-script-cwd-ws');
			writeFileSync(join(ws, 'build.js'), 'const a = 1;\n', 'utf8');
			const { store, byPath } = await harness('routes-script-cwd');
			await store.record(row({ id: 'c1x', cwd: ws, runsScript: true, scriptHit: { file: 'build.js', line: 1, rule: 'delete', text: 'const a = 1;' } }));
			const out = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=c1x' });
			assertEqual(out.json.ok, true, 'cwd 就是那一行的目录，必须用它');
			assertTrue(String(out.json.file).endsWith('build.js'), '路径要从 cwd 拼出来');
		},
	},
	{
		name: '/script：文件在审批后多了两行，按命中行原文找回真实行号',
		async fn() {
			// 相信存下来的行号会滚到错的那一行，比不滚更糟。
			const ws = await freshRoot('route-script2-ws');
			writeFileSync(join(ws, 'danger.js'), '// new\n// lines\nconst a = 1;\nfs.rmSync("/x");\n');
			const { store, byPath } = await harness('routes-script2');
			await store.record(row({ id: 's2x', workspace: ws, scriptHit: { file: 'danger.js', line: 3, rule: 'delete', text: 'fs.rmSync("/x");' } }));
			const out = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=s2x' });
			assertEqual(out.json.ok, true);
			assertEqual(out.json.line, 4, '按原文找回真实行号');
		},
	},
	{
		name: '/script：读不到时说明是哪一种，不假装空白',
		async fn() {
			const ws = await freshRoot('route-script3-ws');
			const { store, byPath } = await harness('routes-script3');
			await store.record(row({ id: 's3x', workspace: ws, scriptHit: { file: 'gone.js', line: 1, rule: 'delete', text: 'x' } }));
			const out = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=s3x' });
			assertEqual(out.json.ok, false);
			assertEqual(out.json.reason, 'missing', '文件没了就是没了');
			// 凭据路径永远不读，哪怕它就在那里
			await store.record(row({ id: 's4x', workspace: ws, scriptHit: { file: '.env', line: 1, rule: 'credentials', text: 'X=1' } }));
			const secret = await callRoute(byPath.get(ROUTES.script), { url: ROUTES.script + '?session=s1&id=s4x' });
			assertEqual(secret.json.reason, 'secret-path', '凭据路径不读');
		},
	},
];

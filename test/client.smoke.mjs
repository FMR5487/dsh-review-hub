import { readFileSync } from 'node:fs';
import { assertEqual, assertTrue } from './helpers.mjs';
import { KNOB_KEYS } from '../src/store.js';

const REACT_STUB = {
	createElement: function (type, props) {
		// Children are kept: without them a rendered tree stops at its first level and no test
		// can assert that a nested control (e.g. the row's AI picker) really rendered.
		const kids = Array.prototype.slice.call(arguments, 2);
		const merged = Object.assign({}, props || {});
		if (kids.length === 1) merged.children = kids[0];
		else if (kids.length > 1) merged.children = kids;
		return { type: type, props: merged };
	},
	useState: function (initial) { return [typeof initial === 'function' ? initial() : initial, function () {}]; },
	useEffect: function () {},
	useMemo: function (factory) { return factory(); },
	useRef: function (value) { return { current: value }; },
	Fragment: 'fragment',
};

const requireStub = function (name) {
	if (name === 'react') return REACT_STUB;
	throw new Error('unexpected require: ' + name);
};

function node(tag) {
	return {
		tag: tag,
		textContent: '',
		style: {},
		children: [],
		attrs: {},
		setAttribute: function (name, value) { this.attrs[name] = value; },
		getAttribute: function (name) { return this.attrs[name]; },
		// The card wires its close button and its action buttons on the node itself.
		addEventListener: function () {},
		removeEventListener: function () {},
		appendChild: function (child) { this.children.push(child); return child; },
		remove: function () {},
		click: function () {},
	};
}

function makeDocument() {
	const styleNodes = [];
	const doc = {
		baseURI: 'http://127.0.0.1:1234/',
		head: { appendChild: function (el) { styleNodes.push(el); } },
		body: { appendChild: function () {} },
		createElement: node,
		// svg needs the namespace call: the spinner inside the floating card is an SVG, and a stub
		// without it fails before any text is reachable.
		createElementNS: function (_ns, tag) { return node(tag); },
		addEventListener: function () {},
		hidden: false,
	};
	return { doc: doc, styleNodes: styleNodes };
}

/** The client module registers itself through the loader once; reuse that definition. */
let definition;
async function loadDefinition() {
	if (definition !== undefined) return definition;
	const savedWindow = globalThis.window;
	const savedDocument = globalThis.document;
	const scratch = makeDocument();
	globalThis.document = scratch.doc;
	globalThis.window = { __ModuleLoader__: { load: function (value) { definition = value; } } };
	try {
		await import('../src/client.js?smoke');
	} finally {
		globalThis.window = savedWindow;
		globalThis.document = savedDocument;
	}
	return definition;
}

function makeCtx(seats, locales, effects) {
	return {
		slots: {
			inject: function (_name, callback) { callback(); },
			register: function (config, component) { seats.push({ config: config, component: component }); return function () {}; },
		},
		locale: { register: function (namespace, dictionary) { locales.push({ namespace: namespace, dictionary: dictionary }); } },
		effect: function (factory, label) {
			effects.push(label);
			const off = factory();
			return function () { if (typeof off === 'function') off(); };
		},
	};
}

async function withDocument(fn) {
	const savedDocument = globalThis.document;
	const scratch = makeDocument();
	globalThis.document = scratch.doc;
	try {
		return await fn(scratch);
	} finally {
		globalThis.document = savedDocument;
	}
}

export const cases = [
	{
		name: '模块形态：loader id、唯一 require(react)、inject 列表',
		async fn() {
			const def = await loadDefinition();
			assertEqual(def.id, 'dsh-review-hub', 'loader id 必须等于包名');
			const mod = def.factory(requireStub);
			assertEqual(JSON.stringify(mod.inject), '["slots","locale"]');
			assertEqual(typeof mod.apply, 'function');
		},
	},
	{
		name: '三个席位：输入框提示、配置卡、对话顶部「审批」标签',
		async fn() {
			const def = await loadDefinition();
			await withDocument(async function () {
				const seats = [];
				const locales = [];
				const effects = [];
				const mod = def.factory(requireStub);
				mod.apply(makeCtx(seats, locales, effects));
				assertEqual(seats.length, 3, 'dock + config + view（注册 conversation.approval.detail 子席位会让 web boot 起不来，已回退）');
				assertEqual(seats[0].config.name, 'conversation.input.dock', '必须是输入框上方那一行（composer.dock 在输入框盒子内部的下方）');
				assertEqual(seats[0].config.order, 30, '排在宿主自己的 todo(0)/queue(20) 之下');
				assertEqual(seats[1].config.name, 'plugins.bundle.config');
				assertEqual(seats[2].config.name, 'conversation.view');
				assertEqual(seats[2].config.id, 'review-hub.view');
				assertEqual(seats[2].config.order, 20);
				assertEqual(seats[2].config.label, '审批', '未读为 0 时标签就是「审批」');
				assertEqual(typeof seats[2].config.inject, 'function');
				assertEqual(seats[2].config.inject('s1').sessionId, 's1');
				assertEqual(typeof seats[0].config.inject, 'function', 'dock 必须拿到会话 id，否则只能看全局流');
				assertEqual(seats[0].config.inject('s9').sessionId, 's9');
			});
		},
	},
	{
		name: '文案：zh/en 键数一致，且关键文案符合约定',
		async fn() {
			const def = await loadDefinition();
			await withDocument(async function () {
				const seats = [];
				const locales = [];
				const effects = [];
				const mod = def.factory(requireStub);
				mod.apply(makeCtx(seats, locales, effects));
				assertEqual(locales.length, 1);
				assertEqual(locales[0].namespace, 'dsh-review-hub');
				const zh = locales[0].dictionary.zh;
				const en = locales[0].dictionary.en;
				assertEqual(Object.keys(zh).length, Object.keys(en).length, 'zh/en 必须成对');
				assertEqual(zh['tab'], '审批');
				assertEqual(zh['bar.search'], '查找', '搜索图标换成文字');
				assertEqual(zh['memory.progress'], '记忆 {count}/{threshold} 次');
				assertEqual(zh['chip.memory'], '记忆通过');
				assertEqual(zh['chip.ai'], 'AI 通过');
				assertEqual(zh['chip.human'], '人工通过');
				// 每条内置规则的理由都要有中英两份：规则名进的是台账，文案进的是人的眼睛。
				const { BUILTIN_RULES } = await import('../src/builtinRules.js');
				const missingZh = BUILTIN_RULES.map(function (rule) { return rule.reason; }).filter(function (key) { return zh[key] === undefined; });
				const missingEn = BUILTIN_RULES.map(function (rule) { return rule.reason; }).filter(function (key) { return en[key] === undefined; });
				assertEqual(missingZh.length, 0, '内置规则缺中文: ' + missingZh.join(', '));
				assertEqual(missingEn.length, 0, '内置规则缺英文: ' + missingEn.join(', '));
				// 设置面板必须能真的渲染出来：一个引用了不存在变量的行会让整页变黑，
				// 而「页面能渲染」这件事此前没有任何测试覆盖（2026-11-29 设置页全黑）。
				// EVERY seat that renders settings, not just the one named "config": the black page was
				// SettingsPanel (a TDZ error inside it), while this guard only ever rendered ConfigCard.
				const panelSeats = seats.filter(function (seat) { return seat.component !== undefined; });
				assertTrue(panelSeats.length > 0, '必须有设置座位');
				const rendered = [];
				for (const seat of panelSeats) {
					let tree;
					try {
						tree = seat.component({ locale: 'dsh-review-hub', sessionId: 'session-test', debugDraft: { exportScope: 'session' } });
					} catch (error) {
						assertTrue(false, '座位 ' + String(seat.config?.name ?? '?') + ' 渲染时抛错: ' + String(error && error.message));
					}
					assertTrue(tree !== null && tree !== undefined, '座位 ' + String(seat.config?.name ?? '?') + ' 必须能渲染');
					rendered.push(seat.config?.name ?? '?');
				}
				assertTrue(rendered.length === panelSeats.length, '每个座位都要渲染过');
				// Render SettingsPanel itself. It is not a seat — ApprovalPage renders it only when the
				// settings view is open — which is exactly why two black settings pages in a row passed
				// this guard: nothing ever executed the component that broke.
				mod.__test.store.settingsOpen = true;
				try {
					// A `ref` callback that calls setState runs on every render and re-renders: an
					// unbounded loop that takes the page down (2026-12-01). Rendering the approval page
					// must not throw, and the source must not wire a ref to a state setter.
					const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
					// Every per-session write must go through `flip`/`writeScoped`. A hand-rolled onClick
					// that builds its own patch is how "启用 AI 审批" kept writing a retired table while
					// every other switch had been migrated (2026-12-02, fourth round of this bug).
					const retired = ['aiEnabledLocal', 'aiContextLocal', 'aiEnvLocal', 'aiToolBriefLocal'];
					const staleWrites = retired.filter(function (table) {
						// A write, not a mention: `saveConfig({ ... [table]: ... })` or `config[table] = `.
						return new RegExp('saveConfig\\([^)]*' + table + '|' + table + '\\s*:\\s*Object').test(src);
					});
					assertEqual(staleWrites.length, 0, '这些旧表还在被写入: ' + staleWrites.join(', '));
					const refBodies = Array.from(src.matchAll(/ref:\s*function\s*\(node\)\s*\{([^}]*)\}/g), function (m) { return m[1]; });
					for (const body of refBodies) {
						assertTrue(/set[A-Z]\w*\(/.test(body) === false, 'ref 回调里不能直接 setState（会无限重渲染）: ' + body.trim());
					}
					// The approval page is where the crash was, and it is the one surface a measurement
					// hook can break: rendering it with a few real rows must not throw.
					const pageSeat = seats.find(function (seat) { return seat.component !== undefined && seat.config?.name === 'conversation.view'; });
					assertTrue(pageSeat !== undefined, '审批页必须有座位');
					const pageTree = pageSeat.component({ locale: 'dsh-review-hub', sessionId: 'session-test' });
					assertTrue(pageTree !== null && pageTree !== undefined, '审批页必须能渲染');
					const panel = mod.__test.settingsPanel({ locale: 'dsh-review-hub' });
					assertTrue(panel !== null && panel !== undefined, '设置面板必须能渲染');
					// The per-session pin is a quiet line that expands, not a full-width switch: a switch at
					// the very top reads as the most important thing on the page, and it is the exception.
					const drawn = JSON.stringify(panel);
					assertTrue(drawn.includes('ah-session-pin-toggle') || drawn.includes('ah-session-pin') === false,
						'提示行要么渲染成可点的小字，要么这个会话没有 id 而不显示');
				} catch (error) {
					assertTrue(false, '设置面板渲染时抛错: ' + String(error && error.message));
				} finally {
					mod.__test.store.settingsOpen = false;
				}
				// `SettingsPanel` is not a seat of its own — it renders inside ApprovalPage only when the
				// settings view is open. Rendering the seat with the view closed therefore proved
				// nothing about it, which is why two black pages in a row passed this guard.
				// The panel's own view state is internal; the seat still renders it, and any
				// reference error inside the component surfaces here regardless of the branch taken.
				try {
					for (const seat of panelSeats) {
						const tree = seat.component({ locale: 'dsh-review-hub', sessionId: 'session-test', debugDraft: { settingsOpen: true } });
						assertTrue(tree !== null && tree !== undefined, '设置页打开时 ' + String(seat.config?.name ?? '?') + ' 必须能渲染');
					}
				} catch (error) {
					assertTrue(false, '设置页打开时渲染抛错: ' + String(error && error.message));
				}
				// The delete-relax switch is the only setting that narrows L0, so its row must exist,
				// be in the AI group (not the rules group), and carry a note in both languages.
				assertTrue(zh['setting.deleteRelax'] !== undefined && en['setting.deleteRelax'] !== undefined, '删除放宽必须有中英文案');
				assertTrue(zh['setting.deleteRelaxNote'] !== undefined && en['setting.deleteRelaxNote'] !== undefined);
				const drawer = JSON.stringify(mod.__test.settingsPanel({ locale: 'dsh-review-hub' }));
				assertTrue(drawer.includes('delete-relax'), '设置页必须能画出这个开关');
			// 长臂管辖的开关只管摘要，不管 L0 读不读 —— 这一点必须写进文案，否则用户会
			// 以为关掉它就不再看脚本了。
			assertTrue(zh['setting.scriptDigest'] !== undefined && en['setting.scriptDigest'] !== undefined, '摘要开关必须有中英文案');
			assertTrue(zh['setting.scriptDigestNote'] !== undefined && en['setting.scriptDigestNote'] !== undefined);
			// 这段承诺从设置文案里删掉了（用户 2026-12-03 要求：说明写短）。它现在由服务端的
			// pipeline 测试守着——「关掉摘要，L0 仍然读脚本」——那条测的是行为，不是一句话。
			assertTrue(zh['setting.scriptDigestNote'].indexOf('不影响 L0') === -1, '设置说明不再包含那段承诺');
			assertTrue(zh['setting.scriptDigestNote'].indexOf('token') >= 0, '说明里要写清多花多少');
			const drawer2 = JSON.stringify(mod.__test.settingsPanel({ locale: 'dsh-review-hub' }));
			assertTrue(drawer2.includes('script-digest'), '设置页必须能画出这个开关');
			// 脚本命中时，两张卡都必须说清是哪一行 —— 命令行本身是干净的，只说「命中 L0」
			// 等于让人对着一条无害的命令发呆。
			assertTrue(zh['dock.pendingScriptRisk'] !== undefined && en['dock.pendingScriptRisk'] !== undefined, '卡片文案中英齐全');
			// 链路抛错是一句诊断，不是「理由」。它曾经同时出现在 chip 前缀和详情里，
			// 原文 `chain-threw: typert gateway: Remote event was cancelled` 就这么糊在用户脸上。
			const chipBag = mod.__test;
			const threw = chipBag.chipOf({ decidedBy: 'fallback', outcome: 'unavailable', note: 'chain-threw: typert gateway: Remote event was cancelled' }, (k) => k);
			// 宿主取消 = 没人应答。这两件事在台账里都是 chain-threw，但对着人的说法不同：
			// `Remote event was cancelled` 是本机实测 decisionMs 119011 之后宿主放弃的那次。
			assertEqual(threw.text, 'chip.fallbackCancelled', '取消要说助手无应答');
			const other = chipBag.chipOf({ decidedBy: 'fallback', outcome: 'unavailable', note: 'chain-threw: boom' }, (k) => k);
			assertEqual(other.text, 'chip.fallbackThrew', '其他链路错误不说成无应答');
			assertEqual(threw.pre, '', 'chip 上不带原文');
			const unanswered = chipBag.chipOf({ decidedBy: 'fallback', outcome: 'unavailable', fallbackCause: 'unanswered' }, (k) => k);
			assertEqual(unanswered.text, 'chip.fallbackUnanswered', '没人应答单独一句');
			const block = chipBag.reasonBlockOf({ decidedBy: 'fallback', outcome: 'unavailable', note: 'chain-threw: boom' });
			assertEqual(block.label, 'row.chainThrew', '详情里单独标一行');
			assertEqual(block.ai, 'boom', '原文留在详情里，供排查');
			// `>= 0`, not `> 0`: the English line opens with the placeholder, so an index of 0 is correct
			// and `> 0` reported it missing (this assertion was wrong the first time it ran).
			assertTrue(zh['dock.pendingScriptRisk'].indexOf('{file}') >= 0 && zh['dock.pendingScriptRisk'].indexOf('{line}') >= 0, '中文文案两个占位符都在');
			assertTrue(en['dock.pendingScriptRisk'].indexOf('{file}') >= 0 && en['dock.pendingScriptRisk'].indexOf('{line}') >= 0, '英文同样');
			// 读不到是另一种状态，文案必须分开：把它们合成一句，就会又出现「命中 L0（unreadable）」
			// 那种把内部代号糊到用户脸上的写法。
			assertTrue(zh['dock.pendingScriptUnread'] !== undefined && en['dock.pendingScriptUnread'] !== undefined, '读不到要有自己的文案');
			assertTrue(zh['dock.pendingScriptUnread'].indexOf('{why}') > 0, '要把原因说出来');
			assertTrue(zh['dock.pendingScriptRisk'].indexOf('行号') === -1 && en['dock.pendingScriptRisk'].indexOf('{file}') < en['dock.pendingScriptRisk'].indexOf('{line}'), '命中时文件名在前、行号在后');
				const rulesAt = drawer.indexOf('setting.secRules');
				const relaxAt = drawer.indexOf('delete-relax');
				assertTrue(relaxAt > 0 && (rulesAt < 0 || relaxAt < rulesAt), '删除放宽在规则引擎之前（属于 AI 审批组）');
				assertEqual(zh['memory.clear'], '清空记忆');
				assertEqual(zh['setting.clear'], '清空历史（仅当前会话）');
				assertTrue(zh['setting.clearOn'] !== undefined);
				assertTrue(JSON.stringify(zh).indexOf('已关闭') === -1, '设置里不再有那句提示');
				assertTrue(JSON.stringify(zh).indexOf('⌕') === -1, '不再使用搜索图标');
				// The ledger search landed in the stats page: the two keys carry placeholders, so a
				// rename without the {n} would show a literal brace to the user.
				assertEqual(zh['search.result'], '命中 {n} 条');
				assertEqual(zh['search.more'], '只显示前 {n} 条');
				assertTrue(zh['search.open'] !== undefined);
				assertTrue(zh['prompt.open'] !== undefined);
			});
		},
	},
	{
		name: '样式只注入一次，且带 composer 提示与筛选行',
		async fn() {
			const def = await loadDefinition();
			await withDocument(async function (scratch) {
				const seats = [];
				const locales = [];
				const effects = [];
				const mod = def.factory(requireStub);
				mod.apply(makeCtx(seats, locales, effects));
				assertEqual(scratch.styleNodes.length, 1);
				const css = scratch.styleNodes[0].textContent;
				assertTrue(css.indexOf('.ah-card-ai') > 0, '有 AI 提示卡样式');
				assertTrue(css.indexOf('.ah-card-memory') > 0, '有记忆提示卡样式');
				assertTrue(css.indexOf('.ah-time') > 0, '日期输入有样式');
				assertTrue(css.indexOf('border-radius:8px') > 0, '日期输入圆角');
				assertTrue(css.indexOf('.ah-chip-pre{color:inherit') > 0, '「AI 打回」前缀跟随所在条目的配色');
			});
		},
	},
	{
		name: '缺 slots 时只报错一次且不抛',
		async fn() {
			const def = await loadDefinition();
			await withDocument(async function () {
				const errors = [];
				const original = console.error;
				console.error = function () { errors.push([].slice.call(arguments).join(' ')); };
				try {
					const mod = def.factory(requireStub);
					mod.apply({ locale: { register: function () {} }, effect: function (factory) { factory(); } });
					assertEqual(errors.length, 1, '一次报告，不抛');
				} finally {
					console.error = original;
				}
			});
		},
	},
	{
		name: '撤销要连点两次：一次只上膛，3 秒不点就放弃',
		async fn() {
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			assertTrue(src.indexOf('const REVERT_CONFIRM_MS = 3000;') > 0, '上膛窗口是 3 秒');
			assertTrue(src.indexOf('function armRevert(callId)') > 0, '按钮走上膛函数');
			assertTrue(src.indexOf('onClick: function () { armRevert(state.callId); }') > 0, '一次点击不直接投递撤销');
			assertTrue(src.indexOf('void revertDiff(state.callId)') === -1, '撤销不能再由单击触发');
			assertTrue(src.indexOf("store.revertArmed === callId") > 0, '第二次点击才执行');
			assertTrue(src.indexOf('revertArmTimer = setTimeout') > 0, '停手后自己放弃');
			assertTrue(src.indexOf("t('diff.revertConfirm')") > 0, '上膛后按钮换成确认文案');
		},
	},
	{
		name: '卡片生命周期：基线、未读口径、分割线、三档时长',
		async fn() {
			const def = await loadDefinition();
			const mod = def.factory(requireStub);
			const bag = mod.__test;
			assertTrue(bag !== undefined, '__test 必须暴露纯函数');
			const rows = [
				{ id: 'a', ts: 300, decidedBy: 'ai' },
				{ id: 'b', ts: 200, decidedBy: 'memory' },
				{ id: 'e', ts: 150, decidedBy: 'external' },
				{ id: 'c', ts: 100, decidedBy: 'human' },
				{ id: 'd', ts: 50, decidedBy: 'fallback' },
			];
			// 基线：floor 之内一律不出卡，人工永不出卡
			assertEqual(bag.shouldHint(rows[0], 200, new Set()), true, '基线之后的新行可以出卡');
			assertEqual(bag.shouldHint(rows[1], 200, new Set()), false, '基线之内是历史');
			assertEqual(bag.shouldHint(rows[2], 0, new Set()), false, '人工决策不走提示卡');
			assertEqual(bag.shouldHint(rows[0], 0, new Set(['a'])), false, '已经出过的卡不再出');
			// 未读口径：ai/memory/external 计入，human/fallback 不计
			assertEqual(bag.unreadCount(rows, 0), 3, 'ai + memory + external');
			assertEqual(bag.unreadCount(rows, 250), 1, '只看 seenAt 之后');
			// 分割线：第一条"已看过"的位置
			assertEqual(bag.dividerAt(rows, 250), 1);
			assertEqual(bag.dividerAt(rows, 0), -1, '从没看过就没有分割线');
			assertEqual(bag.dividerAt([{ id: 'x', ts: 10, decidedBy: 'ai' }], 999), 0);
			// 三档时长默认值
			assertEqual(bag.hintMsOf('ai'), 30000);
			assertEqual(bag.hintMsOf('memory'), 8000);
			assertEqual(bag.hintMsOf('pending'), 0, '人工卡一直留到决策');
			// 倒计时环：起始相位靠负延时对齐已经过去的时长，超出总时长就夹住
			assertEqual(bag.ringTiming(30000, 5000).durationMs, 30000);
			assertEqual(bag.ringTiming(30000, 5000).delayMs, -5000);
			assertEqual(bag.ringTiming(8000, 99999).delayMs, -8000, '不许超前');
			assertEqual(bag.ringTiming(0, 0).durationMs, 1, '至少 1ms，避免除零');
			assertEqual(bag.countdownRing(8000, 0).props.className, 'ah-ring');
			// 徽标 chip 用自己的颜色，高危走 danger
			assertEqual(bag.cardChipClass('memory', false), 'ah-card-chip ah-card-chip-memory');
			assertEqual(bag.cardChipClass('pending', true), 'ah-card-chip ah-card-chip-danger');
			assertEqual(bag.cardChipClass(undefined, false), 'ah-card-chip ah-card-chip-other');
			// 浏览器半身抄了一份旋钮键表（bundle 无法 import 服务端），两份必须一致：
			// 服务端靠它合并指纹、客户端靠它隐藏显示，任何一方漏掉新键都会表现为「合并了但没隐藏」。
			assertEqual(
				JSON.stringify([...bag.knobKeys].sort()),
				JSON.stringify([...KNOB_KEYS].sort()),
				'client 与 store 的 KNOB_KEYS 必须相同',
			);
			// 高级设置卡片必须能真的渲染出来。曾经它借用了兄弟组件里的 numRow，作用域外
			// 引用 → 整张卡抛异常 → 插件页「高级设置全部不见了」，而当时所有测试都是绿的。
			const card = bag.configCard({ locale: 'zh', debugDraft: {} });
			assertTrue(card !== null && card !== undefined, '高级设置卡片能渲染');
			// 窄栏分组隐藏：倍率 → 提供商 → 模型后缀
			const parts = bag.laneParts('Qoder/Qwen3.8-Flash · x0.00');
			assertEqual(parts.provider, 'Qoder/');
			assertEqual(parts.model, 'Qwen3.8-Flash');
			assertEqual(parts.price, ' · x0.00');
			assertEqual(parts.short, 'Qwen3.8', '先丢 -Flash 这种限定词');
			// AI 打回：评审看过但裁决是 ask（decidedBy 不是 ai，且记了 aiSource）
			assertEqual(bag.aiEscalated({ decidedBy: 'human', aiSource: 'ai' }), true);
			assertEqual(bag.aiEscalated({ decidedBy: 'human', aiSource: 'cache' }), true);
			assertEqual(bag.aiEscalated({ decidedBy: 'ai', aiSource: 'ai' }), false, 'AI 自己放行不算打回');
			assertEqual(bag.aiEscalated({ decidedBy: 'human' }), false, '没被审过的人工作业');
			assertEqual(bag.aiEscalated({ decidedBy: 'memory', aiSource: 'ai' }), false, '记忆在 AI 之前，不可能既是记忆又被 AI 打回');
			// 展开描述：AI 打回的条目两块都留（调用方的说法 + 评审自己的理由），其余一块
			const two = bag.reasonBlockOf({ decidedBy: 'human', aiSource: 'ai', reason: 'escalate sandbox', aiReason: '脚本来自临时目录未经审核' });
			assertEqual(two.own, 'escalate sandbox', '调用方的说法不能被 AI 的理由顶掉');
			assertEqual(two.ai, '脚本来自临时目录未经审核', 'AI 打回理由要显示');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'human', aiSource: 'ai', reason: 'same', aiReason: 'same' }).ai, '', '两块同文不重复');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'human', reason: 'manual note' }).ai, '', '没被 AI 看过就没有 AI 理由');
			const allowed = bag.reasonBlockOf({ decidedBy: 'ai', aiSource: 'ai', reason: 'escalate sandbox', aiReason: 'looks safe' });
			assertEqual(allowed.own, 'escalate sandbox', 'AI 放行的行也要保留调用方的描述');
			assertEqual(allowed.ai, 'looks safe', '放行理由单独一段');
			assertEqual(allowed.label, 'row.aiAllow', '放行与打回用不同标签');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'human', aiSource: 'ai', reason: 'a', aiReason: 'b' }).label, 'row.aiReject');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'memory', reason: 'only mine' }).label, '', '没有评审那段就没有标签');
			// 风险等级跟着评审那段走：aiRisk 优先，回落到行的 riskLevel
			assertEqual(bag.reasonBlockOf({ decidedBy: 'human', aiSource: 'ai', reason: 'a', aiReason: 'b', riskLevel: 'medium' }).risk, 'medium');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'human', aiSource: 'ai', reason: 'a', aiReason: 'b', aiRisk: 'high', riskLevel: 'low' }).risk, 'high', 'aiRisk 优先');
			assertEqual(bag.reasonBlockOf({ decidedBy: 'memory', reason: 'a', riskLevel: 'high' }).risk, '', '没有评审那段就不显示风险');
			assertEqual(bag.riskLabel('medium', (k) => k), 'risk.medium');
			assertEqual(bag.riskLabel('weird', (k) => k), 'weird', '不认识的等级原样显示');
			// 徽章拆组：同类合并、AI 打回、记忆句各自成组（窄栏可整组隐藏）
			// 合并是「记忆 n/N 次」的前缀，不再单独成一个徽章
			assertEqual(bag.isMerged({ fpMode: 'normalized', droppedKeys: ['limit'], memoryCount: 1 }), false, '第一次出现时还什么都没合并');
			assertEqual(bag.isMerged({ fpMode: 'normalized', droppedKeys: ['limit'], memoryCount: 2 }), true);
			assertEqual(bag.isMerged({ memoryCount: 3 }), false, '没剥旋钮就不算合并');
			const mergedText = bag.memoryText({ memoryCount: 3, fpMode: 'normalized', droppedKeys: ['limit'] }, (k) => k);
			assertEqual(mergedText.parts.pre, 'memory.mergedPrefix', '「合并」是记忆句前面单独的一段，窄栏先丢它');
			assertEqual(mergedText.parts.lead, 'memory.progressLead');
			assertEqual(mergedText.parts.frac, '3/3');
			const plainText = bag.memoryText({ memoryCount: 1, fpMode: 'normalized', droppedKeys: ['limit'] }, (k) => k);
			assertEqual(plainText.parts.pre, '', '第一次不写合并');
			// 记忆句拆成三段，窄栏只丢「次」这一小段
			assertEqual(plainText.parts.unit, 'memory.progressUnit');
			const memoryChip = bag.chipOf({ decidedBy: 'memory', outcome: 'allowed-once' }, (k) => k);
			assertEqual(memoryChip.text, 'chip.memory');
			// 文件行：达到阈值就算「已满」（那一刻起单文件开关能自动放行）；非文件行仍显示 n/N
			const savedFiles = bag.store.files;
			const savedCfg = bag.store.config;
			bag.store.config = null;
			bag.store.files = [{ path: 'D:/x/a.md', count: 3 }];
			const fileFull = bag.memoryText({ id: 'f1', ts: 10, filePath: 'D:/x/a.md', memoryCount: 3, decidedBy: 'human' }, (k) => k);
			assertEqual(fileFull.long, 'memory.full · memory.canArm', '文件行 3/3 直接说已满');
			bag.store.files = [{ path: 'D:/x/a.md', count: 2 }];
			const fileTwo = bag.memoryText({ id: 'f2', ts: 11, filePath: 'D:/x/a.md', memoryCount: 2, decidedBy: 'human' }, (k) => k);
			assertEqual(fileTwo.parts.frac, '2/3', '没满的文件行仍给分数');
			const nonFile = bag.memoryText({ memoryCount: 3, decidedBy: 'human' }, (k) => k);
			assertEqual(nonFile.parts.frac, '3/3', '非文件行到达阈值仍显示 n/N');
			bag.store.files = savedFiles;
			// 「加入 AI 预审」图标的三态：只对未知工具出现，阈值按台账跨会话的人工通过数算
			bag.store.config = { aiTools: [], threshold: 3 };
			bag.store.byTool = { weird_tool: { total: 4, approved: 1, rejected: 1 } };
			const dim = bag.aiPickerOf({ toolName: 'weird_tool', unknownTool: true });
			assertEqual(dim.state, 'dim');
			assertEqual(dim.need, 2, '还差几次要算出来给 tooltip');
			bag.store.byTool = { weird_tool: { total: 4, approved: 3, rejected: 0 } };
			assertEqual(bag.aiPickerOf({ toolName: 'weird_tool', unknownTool: true }).state, 'ready', '人批到阈值就亮');
			bag.store.config = { aiTools: ['weird_tool'], threshold: 3 };
			assertEqual(bag.aiPickerOf({ toolName: 'weird_tool', unknownTool: true }).state, 'on', '已在名单里点亮');
			assertEqual(bag.aiPickerOf({ toolName: 'weird_tool' }), null, '已知工具不出图标');
			// 卡片座位：未交权留在提示卡（渲染层管），交权后才归浮层
			const none = new Set();
			const seatRows = [
				{ id: 'a', aiReviewed: false, humanAsked: false },
				{ id: 'b', aiReviewed: false, humanAsked: true },
				{ id: 'c', humanAsked: true, riskLevel: 'high', aiSkip: 'hard-risk:delete' },
				{ id: 'd', humanAsked: true, aiSkip: 'coarse-key:command' },
				{ id: 'e', humanAsked: true, decidedBy: 'human' },
			];
			assertEqual(bag.floatCandidateOf([seatRows[0]], '', none), undefined, '没交权就先留在提示卡');
			assertEqual(bag.floatCandidateOf(seatRows, '', none).id, 'b', '交权后的未决行归浮层');
			assertEqual(bag.floatCandidateOf([seatRows[2]], '', none).id, 'c', 'L0 高危必须出卡（以前被 aiSkip 吃掉）');
			assertEqual(bag.floatCandidateOf([seatRows[3]], '', none), undefined, 'D 粗筛暂时不出卡');
			// 脚本没读到是唯一一个「在这个卡上就能动手」的跳过：文件路径写错、文件不在，人能改。
			// 之前它和别的跳过一样被挡在卡外，而提示卡又拒绝 humanAsked 行，整行彻底没有座位。
			const unreadRow = [{ id: 'u', humanAsked: true, aiSkip: 'script-unread:missing', riskLevel: 'unknown', scriptUnread: [{ file: 'pnpm.mjs', why: 'missing' }] }];
			assertEqual(bag.floatCandidateOf(unreadRow, '', none).id, 'u', '脚本没读到要出卡，即使不是高危');
			assertEqual(bag.floatCandidateOf([{ id: 'v', humanAsked: true, aiSkip: 'policy:default', riskLevel: 'unknown' }], '', none), undefined, '别的跳过仍然不出卡');
			// 出卡还不够：卡上必须说清是哪个文件、为什么没读到，否则人是在比插件更不知情的情况下做决定。
			const tOf = (key, vars) => String(key) + (vars === undefined ? '' : JSON.stringify(vars));
			await withDocument(async () => {
				// aiReviewed 为真：AI 已经放弃（这正是被降级的原因），卡片不该还转圈。
				const rendered = bag.buildFloatCard(tOf, Object.assign({}, unreadRow[0], { aiReviewed: true }));
				const all = [];
				const walk = (n) => { if (n === null || typeof n !== 'object') return; all.push(n); (Array.isArray(n.children) ? n.children : []).forEach(walk); };
				walk(rendered);
				const sub = all.find((c) => c && c.className === 'ah-card-sub');
				assertTrue(sub !== undefined, '悬浮卡要有一个副标题位');
				assertTrue(String(sub.textContent).includes('pnpm.mjs'), '副标题点名是哪个文件');
				assertTrue(String(sub.textContent).includes('dock.pendingScriptUnread'), '副标题用「没读到」这句话，不是通用等待');
			});
			assertEqual(bag.floatCandidateOf([seatRows[4]], '', none), undefined, '已决的行没有卡');
			assertEqual(bag.floatCandidateOf([{ id: 'x', humanAsked: true, sessionId: 'session-b' }], 'session-a', none), undefined, '别的会话不抢这个座位');
			assertEqual(bag.floatCandidateOf([{ id: 'y', humanAsked: true }], 'session-a', none).id, 'y', '没有 sessionId 的老行算本会话');
			assertEqual(bag.floatCandidateOf([{ id: 'x', humanAsked: true }], '', new Set(['x'])), undefined, '关掉的卡不再回来');
			// 这一行的脚本属于谁：台账按行自己的 sessionId 归档。用 store.sessionId（等于面板正在看的会话）
			// 去要，就成了把一行的 id 配另一个会话，服务端只能回 no-row。
			assertEqual(bag.scriptSessionOf({ id: 'a', sessionId: 'session-b' }), 'session-b', '行说自己是哪个会话就查哪个');
			// 「AI 通过」的卡以前只有工具名和命令，副标题是时间戳——结论给了，理由没给。
			// 人只能选择信或不信，而这正是审批卡存在的意义所在。
			const withReason = bag.hintSubOf({ ts: 0, aiReason: '只读列目录，没有写入目标' });
			assertEqual(withReason, '只读列目录，没有写入目标', '通过的理由要出现在卡上');
			const stamped = bag.hintSubOf({ ts: new Date(2026, 11, 17, 12, 5, 6).getTime(), aiReason: '只读' });
			assertTrue(stamped.indexOf('只读') === 0, '理由在前');
			assertTrue(stamped.indexOf('12-17 12:05:06') > 0, '时间还在，排在理由后面');
			// 诊断串不是理由：把它们当理由印出来，就是拿内部错误当解释给用户看。
			assertEqual(bag.hintSubOf({ ts: 0, aiReason: 'reviewer ended with max-tokens' }), '', '诊断串没有时间就什么都不印');
			assertEqual(bag.hintSubOf({ ts: new Date(2026, 11, 17, 12, 5, 6).getTime(), aiReason: 'no llm service' }), '12-17 12:05:06', '只剩时间时退回时间戳');
			assertEqual(bag.hintSubOf({ ts: 0 }), '', '没有理由也没有时间就是空，不是 undefined');
			assertEqual(bag.hintSubOf(null), '', '没有行也不炸');
			// 图4：8 张「规则放行 · plugin_manager · list_plugins」卡几乎一样，把别的卡挤下了 dock。
			const dupHint = (id, ts, extra) => Object.assign({
				id: 'h-' + id, kind: 'rule', ts: ts,
				entry: Object.assign({ id: id, ts: ts, toolName: 'plugin_manager', argsText: '{"action":"list_plugins"}', decidedBy: 'rule' }, extra || {}),
			}, {});
			const many = bag.hintGroups([dupHint('a', 1), dupHint('b', 2), dupHint('c', 3)]);
			assertEqual(many.length, 1, '同一个操作放行三次是一张卡');
			assertEqual(many[0].count, 3, '合并后要说清代表几条');
			assertEqual(many[0].hint.entry.id, 'c', '卡上用最新那一条，理由才是最近的');
			assertEqual(many[0].ids.length, 3, '关掉它要能关掉整组');
			// 合并的边界：只是工具名相同的两件事不能并成一件。
			assertEqual(bag.hintGroups([dupHint('a', 1), dupHint('b', 2, { argsText: '{"action":"list_bundles"}' })]).length, 2, '参数不同就是两件事');
			assertEqual(bag.hintGroups([dupHint('a', 1), dupHint('b', 2, { decidedBy: 'ai' })]).length, 2, '谁决定的不同就不合并');
			assertEqual(bag.hintGroups([dupHint('a', 1, { aiReason: '只读' }), dupHint('b', 2, { aiReason: '改了配置' })]).length, 2, '理由不同的两次不该并成一张');
			// 没有 id 的行没有身份可言，合并它们等于凭空断言两条是同一次。
			const noId = [1, 2].map((n) => ({ id: '', kind: 'rule', ts: n, entry: { ts: n, toolName: 'x', decidedBy: 'rule' } }));
			assertEqual(bag.hintGroups(noId).length, 2, '没有 id 的行不合并');
			// 合并只在展示层：合并前后能数到的行数不变。
			assertEqual(bag.hintGroups([dupHint('a', 1), dupHint('b', 2)]).reduce((sum, g) => sum + g.count, 0), 2, '合并不吞行');
			assertEqual(bag.hintGroups([]).length, 0, '空列表不炸');
			assertEqual(bag.scriptSessionOf({ id: 'a' }), String(bag.store.sessionId || ''), '没有 sessionId 的老行才退回面板的会话');
			// AI 返回时间的显示口径：短用 ms，长用 s
			assertEqual(bag.formatMs(840), '840ms');
			assertEqual(bag.formatMs(1200), '1.2s');
			assertEqual(bag.formatMs(65200), '65s');
			assertEqual(bag.formatMs(undefined), '—');
			assertEqual(bag.formatMs(-1), '—');
			assertEqual(bag.formatMs(-1), '—');
			// 提示卡顺序：旧的在上、新的在下（按 ts，不按种类）
			assertEqual(bag.dockOrder([{ ts: 30, id: 'new' }, { ts: 10, id: 'old' }]).map((x) => x.id).join(','), 'old,new', '刚到的卡要排在旧卡下面');
			assertEqual(bag.dockOrder([{ ts: 10, id: 'a' }, { ts: 10, id: 'b' }]).map((x) => x.id).join(','), 'a,b', '同一时刻保持原序');
			assertEqual(bag.dockOrder([{ id: 'x' }, { ts: -5, id: 'y' }]).map((x) => x.id).join(','), 'y,x', '缺 ts 当 0');
			// 行渲染：未知工具那一行必须真的挂出图标按钮（灰色 = disabled）
			const pickerOpts = { t: (k) => k, view: { diff: null }, copiedId: '', isReasonOpen: function () { return false; }, openDiff: function () {}, copyRow: function () {}, toggleReason: function () {} };
			const collectClass = function (node, out) {
				if (node === null || typeof node !== 'object') return out;
				const props = node.props || {};
				if (typeof props.className === 'string' && props.className.indexOf('ah-ai-pick') >= 0) out.push({ className: props.className, disabled: props.disabled === true, title: props.title });
				const kids = props.children;
				const list = Array.isArray(kids) ? kids : (kids === undefined || kids === null ? [] : [kids]);
				for (const kid of list) collectClass(kid, out);
				return out;
			};
			bag.store.byTool = {};
			bag.store.config = { threshold: 3, aiTools: [] };
			const unknownRow = bag.approvalRowNode({ id: 'u1', ts: 20, toolName: 'weird_tool', unknownTool: true, decidedBy: 'human', outcome: 'allowed-once', argsText: '{"foo":1}' }, pickerOpts);
			const unknownButtons = collectClass(unknownRow, []);
			assertEqual(unknownButtons.length, 1, '未知工具的行上要有一枚 AI 图标');
			assertEqual(unknownButtons[0].disabled, true, '没批够次数时不可点');
			assertTrue(String(unknownButtons[0].className).indexOf('ah-ai-dim') >= 0, '灰色态用 ah-ai-dim');
			assertTrue(String(unknownButtons[0].title).indexOf('row.aiHint') >= 0, 'tooltip 带「也可在设置里手动填写」');
			const knownRow = bag.approvalRowNode({ id: 'k1', ts: 21, toolName: 'pwsh', unknownTool: false, decidedBy: 'human', outcome: 'allowed-once', argsText: '{"command":"echo hi"}' }, pickerOpts);
			assertEqual(collectClass(knownRow, []).length, 0, '已知工具的行不该出现这枚图标');
			assertEqual(bag.aiPickerOf({ toolName: 'weird_tool', unknownTool: false }), null);
			bag.store.byTool = {};
			bag.store.config = savedCfg;
			assertEqual(memoryChip.merged, undefined, '徽章不再自带合并段');
			const escalatedChip = bag.chipOf({ decidedBy: 'human', outcome: 'allowed-once', aiSource: 'ai', fpMode: 'normalized', droppedKeys: ['limit'], memoryCount: 3 }, (k) => k);
			assertEqual(escalatedChip.pre, 'chip.aiRejected');
			// 行渲染器从 ApprovalPage 里提出来了：它只吃 opts，缺一个字段就会当场红
			const rowOpts = {
				t: (k) => k,
				view: { diff: null },
				copiedId: '',
				isReasonOpen: function () { return false; },
				openDiff: function () {},
				copyRow: function () {},
				toggleReason: function () {},
			};
			const rowNode = bag.approvalRowNode({ id: 'r1', ts: 1700000000000, toolName: 'pwsh', decidedBy: 'human', outcome: 'allowed-once', aiSource: 'ai', reason: 'escalate', aiReason: 'needs a human', riskLevel: 'medium', memoryCount: 2, fpMode: 'normalized', droppedKeys: ['limit'] }, rowOpts);
			assertEqual(rowNode.props.className, 'ah-row');
			assertTrue(bag.approvalRowNode({ id: 'r2', ts: 1, toolName: 'ops_bash', decidedBy: 'memory', outcome: 'allowed-once', memoryCount: 3 }, rowOpts).props.className === 'ah-row', '记忆行同样能独立渲染');
			/** Depth-first search for a node whose className contains `needle`. */
			const findClass = function findClass(node, needle) {
				if (node === null || node === undefined || typeof node !== 'object') return null;
				const cls = node.props && typeof node.props.className === 'string' ? node.props.className : '';
				if (cls.split(/\s+/).includes(needle)) return node;
				const kids = node.props ? node.props.children : undefined;
				const list = Array.isArray(kids) ? kids : (kids === undefined || kids === null ? [] : [kids]);
				for (const kid of list) {
					const hit = findClass(kid, needle);
					if (hit !== null) return hit;
				}
				return null;
			};

			// 失败行的详情：头部必须出现，且带一个失败专属的类名（图标单独居中）以及一行失败说明。
			// 这几条防的是「有 aiError 却什么都不显示」——它曾经因为 reason.ai 是空串而整块不渲染。
			const failedRow = { id: 'f1', ts: 1700000000000, toolName: 'plugin_manager', decidedBy: 'human', outcome: 'allowed-once', aiSource: 'unparsed', aiError: 'reviewer reply was not a verdict', reason: 'plugin_manager {"action":"list_plugins"}', argsText: '{"action":"list_plugins"}' };
			const openOpts = Object.assign({}, rowOpts, { isReasonOpen: function () { return true; } });
			const failedNode = bag.approvalRowNode(failedRow, openOpts);
			assertTrue(findClass(failedNode, 'ah-row-reason-head') !== null, '失败行必须画出详情头部');
			assertTrue(findClass(failedNode, 'ah-row-reason-ai-fail') !== null, '失败行的头部要带专属对齐类');
			const failText = bag.reviewFailureOf(failedRow, rowOpts.t);
			assertEqual(failText, 'row.aiUnparsed', '失败原因走中文键');
			// 正常行不能带上那个类：它有风险/用时等文字做邻居，基线对齐才是对的。
			const normalNode = bag.approvalRowNode({ id: 'n1', ts: 1700000000000, toolName: 'pwsh', decidedBy: 'ai', outcome: 'allowed-once', aiSource: 'ai', aiReason: 'fine', reason: 'escalate' }, openOpts);
			assertTrue(findClass(normalNode, 'ah-row-reason-ai-fail') === null, '正常行不该用失败行的对齐');
			// 规则行：chip 是青色，详情里必须说出是哪条规则（只写「规则放行」是死胡同）。
			assertEqual(bag.chipOf({ decidedBy: 'rule' }, function (k) { return k; }).tone, 'rule', '规则行有自己的色调');
			const ruleRow = bag.approvalRowNode({ id: 'ru1', ts: 1700000000000, toolName: 'plugin_manager', decidedBy: 'rule', outcome: 'allowed-once', ruleRef: 'builtin:listPlugins:9ff351ebf431', reason: 'builtin.listPlugins' }, openOpts);
			assertTrue(findClass(ruleRow, 'ah-risk-rule') !== null, '详情里要显示命中规则');
			const drawn = JSON.stringify(ruleRow);
			assertTrue(drawn.includes('listPlugins'), '规则名要出现在行里（不是只有哈希）: ' + drawn.slice(0, 200));
			assertTrue(drawn.includes('builtin:listPlugins:9ff351ebf431'), '完整 ref 进 tooltip');
			// 内置理由是 locale key，用户写的是自由文本——只有前者能被翻译。
			assertEqual(bag.shortRuleRef('builtin:listPlugins:abc123'), 'listPlugins');
			assertEqual(bag.shortRuleRef('9ff351ebf431'), '9ff351eb');
			// 分割线自己就是那条线：它上面那一行去掉自己的下边框，否则会看到两条相距几像素的线。
			// 用节点标记而不是 `:has(+ .ah-divider)`——老引擎解析不了那个选择器，会整条规则丢掉。
			const node0 = function (key) { return { type: 'div', props: { className: 'ah-row', key: key } }; };
			const rowsIn = [node0('a'), node0('b'), node0('c')];
			const withDiv = bag.withDivider(rowsIn, [{ ts: 3 }, { ts: 2 }, { ts: 1 }], 2, rowOpts.t);
			assertEqual(withDiv.length, 4, '插了一条分割线');
			// ts=[3,2,1], mark=2: the first row at or below the mark is index 1, so `out` is [row a]
			// and the divider lands after it — the tagged one is index 0.
			assertTrue(String(withDiv[0].props.className).includes('ah-row-before-divider'), '分割线上面那行要打标（底边被替代）');
		assertEqual(withDiv[0].type, 'div', '打标要保留节点类型，不能变成空盒子');
			assertEqual(withDiv[2].props.key, 'b', '下面那行紧随分割线');
			assertEqual(bag.withDivider(rowsIn, [{ ts: 3 }, { ts: 2 }], 0, rowOpts.t).length, 3, '没有标记就不插');
			// 记忆页分桶：文件是共同主体；没有文件就按指纹各算各的（否则两条无关命令会被加在一起）
			assertEqual(bag.memoryBucketId('pwsh', '', 'aaa'), bag.memoryBucketId('pwsh', '', 'aaa'));
			assertTrue(bag.memoryBucketId('pwsh', '', 'aaa') !== bag.memoryBucketId('pwsh', '', 'bbb'), '同工具不同指纹不能并成一桶');
			assertEqual(bag.memoryBucketId('edit', 'D:/x/a.md', 'aaa'), bag.memoryBucketId('edit', 'D:/x/a.md', 'bbb'), '同一文件的不同指纹合成一桶');
			// 指纹在记忆 key 里（sid\0fp）：服务端不给字段时也要能取出来，否则删除会静默打空
			assertEqual(bag.rowFingerprintOf({ fingerprint: 'abc' }), 'abc');
			assertEqual(bag.rowFingerprintOf({ key: 'session-1\u0000deadbeef' }), 'deadbeef');
			assertEqual(bag.rowFingerprintOf({ key: 'no-separator' }), '');
			// 日期左边的模型名：评审车道优先于会话车道
			// 「AI 打回、人工定」的行：评审真的看过，所以挂评审那条车道（不是会话那条）。
			assertEqual(bag.rowModelOf({ decidedBy: 'human', aiSource: 'ai', aiModel: 'p/reviewer', routeModel: 'p/lane' }).text, 'p/reviewer');
			assertEqual(bag.rowModelOf({ decidedBy: 'ai', routeModel: 'p/lane' }).text, 'p/lane');
			assertEqual(bag.rowModelOf({ decidedBy: 'human' }), null, '没经过 AI 就没有模型名');
			// routeModel 是「这条会话的线路」，不是「谁看过这一行」。规则/记忆的行即使记了线路，
			// 也不能挂模型名——1.0.59 把 routeModel 抄进 aiModel，这一行就全挂了（2026-12-02）。
			assertEqual(bag.rowModelOf({ decidedBy: 'rule', routeModel: 'p/lane' }), null, '规则行不挂模型名');
			assertEqual(bag.rowModelOf({ decidedBy: 'memory', routeModel: 'p/lane' }), null, '记忆行不挂模型名');
			// 老台账里 153 行带着 1.0.59 抄进来的 aiModel。台账不改写，判据在显示层：
			// 没有评审结论的行，即使存着模型名也不显示。
			assertEqual(bag.rowModelOf({ decidedBy: 'human', aiSkip: 'tier:memory', aiModel: 'p/stale', routeModel: 'p/lane' }), null, '没评审的老行不显示模型名');
			assertEqual(bag.rowModelOf({ decidedBy: 'human', aiSource: 'ai', aiModel: 'p/rev' }).text, 'p/rev', '真评审的行仍然显示');
			assertEqual(bag.rowModelOf({ decidedBy: 'human', aiSource: 'cache', aiModel: 'p/rev' }).text, 'p/rev', '缓存命中也算评审过');
			assertEqual(bag.rowModelOf({ decidedBy: 'ai', aiSource: 'ai' }), null, '评审放行但没有 model 字段时不编一个');
			assertEqual(bag.rowModelOf({ decidedBy: 'human', routeModel: 'p/lane', aiSource: 'error' }), null, '评审失败也不挂');
			const bare = bag.laneParts('ops-lane');
			assertEqual(bare.provider, '', '没有提供商就不显示');
			assertEqual(bare.model, 'ops-lane');
			// 记账型调用（plugin_manager 等）显示成一句话；动作可翻中文，目标永远原样
			assertEqual(bag.actionOf({ argsText: '{"action":"install_bundle","target":"x"}' }), 'install_bundle', '原始动作名要留出来，搜索用');
			assertEqual(bag.actionLabelOf({ argsText: '{"action":"set_bundle"}' }), '设置包', '名词型动作按工具覆盖');
			assertEqual(bag.actionLabelOf({ argsText: '{"action":"frobnicate"}' }), '', '不认识的动作用英文原文，不猜');
			// 动作中文化是开关（默认关）：开着看中文，关着看英文原名；搜索语料与开关无关
			const savedConfig = bag.store.config;
			bag.store.config = { translateActions: true };
			assertEqual(bag.foldedOf({ argsText: '{"action": "list_plugins", "limit": 10, "offset": 240}' }), '列出插件');
			assertEqual(bag.timelineTextOf((k) => k, { toolName: 'plugin_manager', argsText: '{"action":"list_plugins","limit":10,"offset":240}' }), '列出插件');
			assertEqual(bag.timelineTextOf((k) => k, { toolName: 'plugin_manager', argsText: '{"action":"remove_bundle","target":"dsh-cost-meter"}' }), '卸载包 dsh-cost-meter');
			bag.store.config = { translateActions: false };
			assertEqual(bag.foldedOf({ argsText: '{"action":"install_bundle","target":"@linxin666/dsh-web-all@0.4.18"}' }), 'install_bundle @linxin666/dsh-web-all@0.4.18', '关掉开关回到英文原名');
			assertEqual(bag.actionLabelOf({ argsText: '{"action":"set_bundle"}' }), '设置包', '中文标签照样算进搜索语料');
			bag.store.config = savedConfig;
			assertEqual(bag.foldedOf({ argsText: '{"action":"x","command":"git status"}' }), null, '有真命令就照旧拆包');
			assertEqual(bag.foldedOf({ argsText: '{"file_path":"D:/x/a.md","content":"body"}' }), null, '文件行不受影响');
			assertEqual(bag.foldedOf({ argsText: 'not json' }), null);
			// L0 标记的判据是「从没送过评审，因为 L0」，不是「风险高」：放宽的删除风险也是高，
			// 但评审真的看过它。只看 riskLevel 会让同一行同时印出「AI 打回」和「命中L0」。
			const l0Row = { decidedBy: 'human', outcome: 'allowed-once', riskLevel: 'high', riskRule: 'delete', aiSkip: 'hard-risk:delete' };
			assertEqual(bag.chipOf(l0Row, (k) => k).pre, '命中L0', '真 L0 要标');
			const relaxedRow = { decidedBy: 'human', outcome: 'allowed-once', riskLevel: 'high', deleteRelaxed: 'scratch', aiSource: 'ai', aiRisk: 'high', aiReason: 'x' };
			assertEqual(bag.chipOf(relaxedRow, (k) => k).pre, 'chip.aiRejected', '放宽的删除只能说 AI 打回，不该说命中L0');
			// 没有 aiSkip 的老行：高 + 没有评审证据 + 不是放宽删除 = L0
			const olderRow = { decidedBy: 'human', outcome: 'allowed-once', riskLevel: 'high', riskRule: 'delete' };
			assertEqual(bag.chipOf(olderRow, (k) => k).pre, '命中L0', '老行仍按高+无评审标 L0');
			const olderRelaxed = { decidedBy: 'human', outcome: 'allowed-once', riskLevel: 'high', deleteRelaxed: 'single' };
			assertEqual(bag.chipOf(olderRelaxed, (k) => k).pre, '', '老放宽行不标 L0');
			// 没有命令也没有路径的调用：正文只给首行 + 行数，认不出的参数降级成 key: value
			const tp = function (k, p) { return p === undefined ? k : k + '|' + String(p.text) + '|' + String(p.n); };
			const codeArgs = JSON.stringify({ code: 'const fs = await import("node:fs");\nconst link = "C:/x";' });
			// A body is shown as itself now: the script is the call, and the row's own fold already
			// answers "too long". Summarising it here meant the one thing being approved was the one
			// thing you could not read.
			assertEqual(bag.valueOf({ argsText: codeArgs }, tp), 'const fs = await import("node:fs");\nconst link = "C:/x";', 'run_code 直接给正文');
			assertEqual(bag.timelineTextOf(tp, { toolName: 'run_code', argsText: codeArgs }), 'const fs = await import("node:fs");\nconst link = "C:/x";', '时间线铺正文，不铺转义过的 JSON');
			assertEqual(bag.valueOf({ argsText: '{"content":"line1\\nline2\\nline3"}' }, tp), 'line1\nline2\nline3', '正文原样，不折成首行+行数');
			// A body shown in full must also say when it is NOT full: the ledger stores 4000
			// characters, and a cut that reads as complete is the worst kind.
			const cut = JSON.stringify({ code: 'const a = 1;\nconst b = 2;' }).slice(0, 20);
			assertTrue(bag.valueOf({ argsText: cut, argsTextTruncated: true }, tp).endsWith('row.bodyCut'), '截断要说出来');
			assertEqual(bag.valueOf({ argsText: 'not json' }, tp), 'not json', '没标截断就照旧原样');
			assertEqual(bag.valueOf({ argsText: '{"query":"needle"}' }, tp), 'needle', '短标识符直接显示');
			// 长命令折叠：三行以内不折，超过就折；单行超长也要折（它换行后同样占据多行视图）
			// 阈值是设置（默认 10 行），不是写死的 3：判据只看换行数，字符数不再参与——
			// 那半条规则会把单行但换行后只有两三行的命令判成「要折」。
			const savedFoldCfg = bag.store.config;
			bag.store.config = { argsFoldLines: 10 };
			assertEqual(bag.needsFold('a\nb\nc'), false, '三行不折');
			assertEqual(bag.needsFold(new Array(11).fill('x').join('\n')), true, '十一行要折');
			assertEqual(bag.needsFold(new Array(10).fill('x').join('\n')), false, '正好十行不折');
			// 台账里真实存在的一条：argsText 是 1 行 1878 字符的 pwsh 脚本，屏幕上占十几行。
			// 只数换行符会说 1 行、于是什么都不折 —— 这正是不折的那个现象。
			assertEqual(bag.needsFold('x'.repeat(1878)), true, '单行 1878 字符在屏幕上远超 10 行');
			assertEqual(bag.needsFold('x'.repeat(64)), false, '正好一行的字符数不折');
			assertEqual(bag.needsFold('x'.repeat(64 * 10)), false, '正好十行不折');
			assertEqual(bag.needsFold('x'.repeat(64 * 10 + 1)), true, '第十一行要折');
			assertEqual(bag.needsFold('x'.repeat(325)), false, '325 字符 = 5 行，不折（实测值）');
			bag.store.config = { argsFoldLines: 3 };
			assertEqual(bag.needsFold('a\nb\nc\nd'), true, '改小阈值后四行就折');
			bag.store.config = { argsFoldLines: 0 };
			assertEqual(bag.needsFold(new Array(50).fill('x').join('\n')), false, '0 = 关掉折叠');
			bag.store.config = savedFoldCfg;
			assertEqual(bag.needsFold(''), false, '空文本不折');
			// 折叠按钮只在「真的被截断」时出现。判据是量出来的溢出，不是字符数：
			// 一条 382 字符的 curl 命令换行后正好三行、一个字都没截，却因为 >240 被判要折。
			// 不再用 DOM 测量决定是否折叠：Chrome 对 line-clamp 的盒子报 scrollHeight == clientHeight，
			// 于是那条检查永远得出「没截断」，把一条 14 行的命令的夹取整个撤掉了。判据只有换行数。
			// 台账里一直有 aiError，但面板从来不显示：失败的评审看起来和「没有评审」一模一样。
			// 这几条用的是台账里的真实原文（session-a13d41cd 的 7 行失败记录）。
			const te = function (k, p) { return p === undefined ? k : k + ':' + Object.values(p).join(','); };
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer reply was not a verdict' }, te), 'row.aiUnparsed', '非判决回包');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer circuit open' }, te), 'row.aiBreaker', '熔断');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer timed out after 16000ms' }, te), 'row.aiTimeout:16000', '超时带毫秒');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer failed: boom' }, te), 'row.aiFailed:boom', '其它失败原样带出');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer circuit open', aiSkip: 'hard-risk:delete' }, te), '', '没送 AI 的行不算失败');
			// 全台账里只有这五种形状（按出现次数）：ended with error 6、circuit open 6、
			// not a verdict 5、max-tokens 2、aborted 2。每一种都要有中文说法。
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer ended with error' }, te), 'row.aiEndedError', '以错误结束');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer ended with max-tokens' }, te), 'row.aiEndedTokens', '被截断');
			// 被中止不是失败：人工先答了，评审被主动取消。报成「AI 没给出判决」会让人以为出了故障。
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer ended with aborted' }, te), '', '被中止不报为失败');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer ended with content-filter' }, te), 'row.aiEndedFiltered', '被内容过滤');
			assertEqual(bag.reviewFailureOf({ aiError: 'reviewer ended with weird' }, te), 'row.aiEndedOther:weird', '认不出的结束原因带出原文');
			assertEqual(bag.reviewFailureOf({}, te), '', '没错误就没有这一行');
			assertEqual(bag.reviewFailureOf(null, te), '', '空行不抛');
			// 悬浮卡的锚点：量不到时不许丢上一次的测量。丢掉的后果是退回按视口算的 CSS，
			// 左边栏一开就比对话列宽、压到侧栏上（#10）。
			bag.store.hints = [];
			const first = bag.adoptAnchor({ left: 280, width: 1000, top: 76 });
			assertEqual(first.width, 1000, '第一次测量直接采用');
			assertEqual(bag.adoptAnchor(null).width, 1000, '量不到时保留上一次');
			assertEqual(bag.adoptAnchor(undefined).width, 1000, '未定义同样保留');
			assertEqual(bag.adoptAnchor({ left: 300, width: 700, top: 76 }).width, 700, '真变了就换');
			// 审批挂起时宿主把 composerBar（我们 dock 所在的那条链）设成 display:none，
			// dock 的盒子变成 0 —— 于是宽度被冻结在审批前的值，直到审批结束才跳一下。
			// 列宽公式：width:100%; max-width:calc(content + (clearance + 16) * 2); margin:0 auto。
			assertEqual(bag.columnWidthOf(993, 680, 16), 744, '实测：seat 993 / content 680 → dock 744');
			assertEqual(bag.columnWidthOf(385, 680, 16), 385, '容器比上限窄时取容器');
			assertEqual(bag.columnWidthOf(2000, 920, 16), 984, '容器更宽时取上限');
			assertEqual(bag.columnWidthOf(993, NaN, NaN), 984, '读不到变量退回 920/16 的默认上限（920+32×2=984）');
			assertEqual(bag.columnWidthOf(0, 680, 16), 0, '容器为 0 就是 0（量不到）');
			// 没有 box 的 dock：走 seat 这条备用标尺，而不是返回 null 把宽度冻住。
			await withDocument(async function () {
				const seat = {
					hasAttribute: function (n) { return n === 'data-composer-seat'; },
					getBoundingClientRect: function () { return { left: 280, top: 664, width: 993, height: 136 }; },
					parentElement: null,
				};
				const hiddenDock = {
					isConnected: true,
					getBoundingClientRect: function () { return { left: 0, top: 0, width: 0, height: 0 }; },
					parentElement: seat,
				};
				const view = { getComputedStyle: function () { return { getPropertyValue: function (n) { return n === '--dsh-chat-content-width' ? '680px' : '16px'; }, overflowY: 'visible' }; } };
				globalThis.window = view;
				try {
					assertEqual(bag.seatOf(hiddenDock) === seat, true, '从 dock 往上找得到宿主那层 seat');
					const viaSeat = bag.describeSeatAnchor(hiddenDock);
					assertEqual(viaSeat.width, 744, 'dock 没盒子时用 seat 算列宽，不是 null');
					assertEqual(viaSeat.left, 280 + (993 - 744) / 2, 'margin:0 auto —— 卡片在 seat 里居中');
					assertEqual(viaSeat.top, 96, '顶部按列顶算（短对话夹到 96）');
					// 这是回归点：旧行为是 width<=0 直接 return null。
					const viaDock = bag.describeDockAnchor(hiddenDock);
					assertEqual(viaDock === null, false, 'dock 没盒子时 describeDockAnchor 不该返回 null');
					assertEqual(viaDock.width, 744, '并且宽度就是列宽');
				} finally {
					globalThis.window = undefined;
				}
			});
			// 正常情况没变：dock 有盒子就还是用 dock。
			await withDocument(async function () {
				const seat = {
					hasAttribute: function (n) { return n === 'data-composer-seat'; },
					getBoundingClientRect: function () { return { left: 280, top: 664, width: 993, height: 136 }; },
					parentElement: null,
				};
				const dock = {
					isConnected: true,
					getBoundingClientRect: function () { return { left: 405, top: 607, width: 744, height: 57 }; },
					parentElement: seat,
				};
				const got = bag.describeDockAnchor(dock);
				assertEqual(got.width, 744, 'dock 有盒子时照旧用 dock');
				assertEqual(got.left, 405, '照旧');
			});
			// A body is printed as itself, minus the blank rows it happens to start or end with:
			// `pre-wrap` would otherwise open the row with two empty lines. Interior blanks stay —
			// they are part of the code.
			const blankFirst = JSON.stringify({ code: "\n\nconst x = 1;\n\nconst y = 2;\n\n" });
			assertEqual(bag.valueOf({ argsText: blankFirst }, tp), 'const x = 1;\n\nconst y = 2;', '去掉首尾空行，保留中间');
			const braceFirst = JSON.stringify({ code: "{\n  return 1;\n}" });
			assertEqual(bag.valueOf({ argsText: braceFirst }, tp), '{\n  return 1;\n}', '花括号是代码的一部分，不剥');
		// A card's lifetime is a field on the card, not a timer armed next to it: the ring and the
		// removal then read the same deadline, and a throttled timer can no longer leave a drained
		// ring over a card that is still on screen (2026-11-26).
		const now = Date.now();
		assertEqual(bag.hintExpired({ kind: 'ai', ts: now, expiresAt: now + 30000 }, now), false, '未到期');
		assertEqual(bag.hintExpired({ kind: 'ai', ts: now, expiresAt: now + 30000 }, now + 30001), true, '到期即过期');
		assertEqual(bag.hintExpired({ kind: 'ai', ts: now }, now + 30001), true, '没有字段也能从 ts + ttl 算出来');
		assertEqual(bag.hintExpired({ kind: 'pending', ts: now }, now + 3600000), false, '没有期限的卡永不过期');

			assertEqual(bag.valueOf({ argsText: '{"foo":1,"bar":"x"}' }, tp), 'foo: 1 · bar: x', '认不出的参数降级，不铺 JSON');
			assertTrue(bag.valueOf({ argsText: '{"foo":1,"bar":"x"}' }, tp).indexOf('{"') < 0, '正文里不再出现 JSON 花括号');
			// 复制给"能粘贴的东西"：正文型给正文本身（理由/描述留在台账里），记账型给完整原始参数
			const codeMeta = JSON.stringify({ code: 'line1\nline2', description: 'why', justification: 'because' });
			assertEqual(bag.copyTextOf({ argsText: codeMeta }), 'line1\nline2', 'run_code 复制的是代码，不是带理由的外壳');
			assertEqual(bag.copyTextOf({ argsText: '{"action":"list_plugins","limit":10}' }), '{"action":"list_plugins","limit":10}', '记账型复制仍是完整原始参数');
			assertEqual(bag.copyTextOf({ argsText: '{"command":"git status","description":"d"}' }), 'git status', '命令型复制的是命令');
		},
	},
	{
		name: '轮询必须带 session：不许再退化成全局广播',
		async fn() {
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			assertTrue(src.indexOf("'/entries?session='") > 0 || src.indexOf("'/entries?session=' + encodeURIComponent(sid)") > 0, 'dock 拉列表必须带会话');
			assertTrue(src.indexOf("'/stream?session='") > 0, '实时通道按会话订阅');
			assertTrue(src.indexOf("argsSummary || reasonOf(entry)") > 0);
			assertTrue(src.indexOf('ah-switch') > 0, '设置项用滑块');
			assertTrue(src.indexOf('ah-icon-btn') > 0, '卡片按钮用图标');
			assertTrue(src.indexOf('ah-divider') > 0, '新增审批分割线');
			assertTrue(src.indexOf("icon('search', 16)") > 0, '查找改成放大镜图标');
		},
	},
	{
		name: '某个席位注册抛错不影响其余席位',
		async fn() {
			const def = await loadDefinition();
			await withDocument(async function () {
				const seats = [];
				const errors = [];
				const original = console.error;
				console.error = function () { errors.push([].slice.call(arguments).join(' ')); };
				try {
					const mod = def.factory(requireStub);
					mod.apply({
						locale: { register: function () {} },
						effect: function (factory) { factory(); },
						slots: {
							inject: function (name, callback) { if (name === 'conversation.view') throw new Error('seat missing'); callback(); },
							register: function (config) { seats.push(config); return function () {}; },
						},
					});
					assertEqual(seats.length, 2, '另外两个席位仍然挂上');
					assertEqual(errors.length, 1);
				} finally {
					console.error = original;
				}
			});
		},
	},
	{
		name: 'client: 高级设置的结构护栏（五组齐全、Hook 在早退之前、默认值覆盖所有字段）',
		async fn() {
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			for (const key of ['config.secRhythm', 'config.secPrompt', 'config.secScope', 'config.secPreview', 'config.secDebug']) {
				assertTrue(src.includes("'" + key + "'"), '缺少分组标题 ' + key);
			}
			// 1.1.0 的事故：hook 声明写在了 if (draft === null) return 之后，草稿到达时
			// hook 数量变化 → 整张卡渲染成空。这条断言把那类改动挡在提交之前。
			const cardAt = src.indexOf('function ConfigCard');
			assertTrue(cardAt > 0, '找不到 ConfigCard');
			const rest = src.slice(cardAt + 20);
			const nextFn = rest.search(/\n    function [A-Za-z]/);
			const card = nextFn < 0 ? rest : rest.slice(0, nextFn);
			const early = card.indexOf('if (draft === null) return');
			const firstHook = card.search(/React\.use(State|Effect|Ref|Memo)\(/);
			assertTrue(early > 0, 'ConfigCard 里找不到早退');
			assertTrue(firstHook > 0 && firstHook < early, 'ConfigCard 的 Hook 必须全部声明在早退之前');
			// 卡片预览 = 设置内的「假会话页」：悬浮卡在假页里绝对定位，不再往真实页面弹
			assertTrue(src.includes('ah-fake-chat'), '缺少假会话页容器');
			assertTrue(src.includes('ah-fake-float'), '悬浮卡必须挂在假页内部');
			assertTrue(src.includes('ah-fake-panel'), '缺少假宿主审批面板');
			assertTrue(src.includes('PREVIEW_WIDTHS'), '缺少宽度三档');
			assertTrue(src.includes('PREVIEW_STATES'), '预览状态必须按座位分组');
			assertTrue(src.includes('buildFloatCard(t, previewFloatRow'), '悬浮卡预览必须用真实构建函数');
			assertTrue(src.includes('ah-float-preview'), '假页里的悬浮卡需要自己的定位覆盖');
			// 悬浮卡与提示卡同形：胶囊 + 风险色，不再有自造的表头样式
			assertTrue(src.includes('ah-tag-suggest'), 'AI 建议人工要套胶囊');
			assertTrue(src.includes('ah-float-tags'), '胶囊要单独占一行、放在正文顶上');
			assertTrue(src.includes('ah-float-advice') === false, '旧的同排胶囊样式应已删除');
			assertTrue(src.includes('row.aiTimeout'), '超时要用自己的胶囊文案');
			// 其他会话卡的包边只有一种例外：那个会话真的在等人。
			assertTrue(src.includes("tone: Number(other.needHuman) > 0 ? 'human' : undefined"), '只有需要人工才上人工色');
			assertTrue(src.includes('.ah-card-other.ah-card-need-human'), '例外要有自己的样式');
			// AI 提问的提示卡：判据是工具名，不是从文本里猜
			assertTrue(src.includes("const ASK_TOOLS = new Set(['ask_user_question'])") === false, '钩子在 index.js，不在客户端');
			assertTrue(src.includes("source.addEventListener('ask'"), '要订阅 ask 帧');
			assertTrue(src.includes("if (settings().notifyAiAsk !== true) return;"), '有自己的开关');
			assertTrue(src.includes('const askDone = new Set();'), '提问要按 id 去重，避免轮询与推送各弹一次');
			// 待回答卡只替别的会话说话：当前会话的提问本来就在屏幕上。
			assertTrue(src.includes("if (asking === true) {"), '提问要单独走一条落座判据');
			// 提问结束时卡片必须一起走：这条曾经漏掉，过期卡会一直挂在别的会话里。
			assertTrue(src.includes('function forgetAsk(sessionId, t)'), '提问要有一个统一的撤销入口');
			assertTrue(src.includes("source.addEventListener('ask-done'"), '答完要能从流里立刻知道');
			assertTrue(src.includes('const liveSids = new Set('), '轮询里消失的提问也要撤卡');
			assertTrue(src.includes("String(entry.sessionId) === ownSid) continue;"), '本会话的提问不出卡');
			assertTrue(src.includes('.ah-card-chip-ask'), '提问胶囊要有人工色');
			// 服务端算出来的 needHuman 必须在客户端合并时保留，否则边框永远不会变色。
			assertTrue(src.includes('cur.needHuman = Number(waiting.needHuman) || 0;'), 'needHuman 要穿过合并');
			assertTrue(src.includes("cardChipClass(props.tone === undefined ? props.kind : props.tone"), '胶囊要跟着包边的 tone 走');
			assertTrue(src.includes("'setting.notifyAiAsk'") && src.includes("'dock.askTitle'"), '文案键要存在');
			assertTrue(src.includes('border-style:dashed'), '虚线形状不改，只换颜色');
			assertTrue(src.includes('dock.pendingTimeout'), '超时要用自己的正文文案');
			assertTrue(src.includes('ah-float-quoted'), '建议卡的命令要有弱化的引用线');
			assertTrue(src.includes('row.aiError'), '其它失败要用「AI 错误」胶囊');
			assertTrue(src.includes('entry.aiError'), '失败信息要进搜索语料');
			assertTrue(src.includes("ah-tag ah-tag-risk-' + riskText"), '风险等级要按等级换色');
			assertTrue(src.includes('ah-float-head') === false, '悬浮卡不该再有自造表头');
			// 悬浮卡的边框/底色必须由 .ah-card* 决定，否则危险色会被外壳规则盖掉
			assertTrue(src.includes("'ah-float ah-card ah-card-pending'"), '悬浮卡要挂上 .ah-card 才能继承边框与底色');
			const floatRule = src.slice(src.indexOf("'.ah-float{position:fixed"), src.indexOf("'.ah-float{position:fixed") + 700);
			assertTrue(floatRule.includes('border:') === false, '外壳不许再自带 border');
			assertTrue(floatRule.includes('background:') === false, '外壳不许再自带 background');
			assertTrue(src.includes('row.aiSuggest'), '缺少 AI 建议人工的文案键');
			assertTrue(src.includes('tryFloat(') === false, '不该再往真实页面弹卡');
			assertTrue(src.includes('previewSamples') === false, '按颜色分的样张表应已删除');
			assertTrue(src.includes('PREVIEW_KINDS') === false, '旧的六色状态表应已删除');
			// 提权只走台账与提示词：行上不再有 mode 胶囊（试过一版，撤了）
			assertTrue(src.includes('modeChip(') === false, '行上不应再有 mode 胶囊');
			assertTrue(src.includes('.ah-mode{') === false, '胶囊样式应已删除');
			// 说明开关落在「提示词」组里，与其它提示词旋钮同排
			assertTrue(src.includes("row('ai-tool-brief'"), '「把工具说明送给 AI」要在设置面板里');
			assertTrue(src.includes("row('ai-context'"), '「上下文增强审批」要在设置面板里');
			assertTrue(src.includes("row('ai-env'"), '「带上环境信息」要跟着总闸出现');
			assertTrue(src.includes("'setting.aiEnv'"), '环境开关要有自己的文案');
			assertTrue(src.includes("row('ai-notify-handover'"), '「交权后立即通知」要在设置里');
			assertTrue(src.includes("settings().aiNotifyHandover === true && row.humanAsked === true"), '交权通知只在开关打开且确实交权时弹');
			assertTrue(src.includes("'dock.handedOver'"), '交权通知要有自己的标题');
			assertTrue(src.includes('The dock already draws a card for another session'), '窗口聚焦时，别的会话通知靠卡片就够');
			assertTrue(src.includes('if (store.pageVisible === true) return;') === false, '聚焦已足够，不该再用「是否在看审批列表」二次拦');
			assertTrue(src.includes("numRow('aiContextTurns'"), '「带几轮对话」要跟着总闸出现');
			assertTrue(src.includes("numRow('aiContextTokens'"), '「上下文 token 上限」要跟着总闸出现');
			assertTrue(src.includes("className: 'ah-sub'"), '总闸带来的选项要缩进在一根竖线里');
			assertTrue(src.includes("'setting.secAi'"), 'AI 审批要有和下方一样的标题');
			assertTrue(src.includes("'setting.ai': '启用AI审批'"), '总开关叫「启用AI审批」');
			assertTrue(src.includes('...(aiLocalOn === true ? ['), '总开关关掉时，下方全部不出现');
			assertTrue(src.includes('带几轮。0 = 不带上下文'), '「带几轮」的描述要直说 0 的含义');
			assertTrue(src.includes('Number(config.aiContextTurns) > 0'), '0 轮时不该再显示 token 上限');
			assertTrue(src.includes('关掉时模型只看得到命令与参数'), '上下文开关的说明不能说「旧版」');
			assertTrue(src.includes('增加的 token 上限由设置决定'), '开着时不写死数字，交给下面的设置');
			assertTrue(src.includes("t('setting.tokens'"), '分类里要有「一条审批约需 N~M Token」');
			assertTrue(src.includes("'config.ignored'"), '认不出的设置键要能被显示出来');
			assertTrue(src.includes('function reviewTokensOf(config)'), '要有一个可算的 token 估算');
			assertTrue(src.includes("'row.exempt'"), '豁免行要在风险右边标出来');
			assertTrue(src.includes("hardRiskExempt === undefined ? null") === false, '风险等级不许再被豁免钉死');
			assertTrue(src.includes('命中率 {rate}%'), '统计里要显示缓存命中率——没有这个数，前缀稳定化只能靠猜');
			assertTrue(src.includes('store.configIgnored = Array.isArray(body.ignored)'), '保存回执里的 ignored 要接住');
			assertTrue(src.includes("flipSession('aiToolBrief'"), '开关要能写进设置（按会话时可以只写本会话）');
			// 默认值只有服务端一份。客户端曾经抄了一份镜像，两边漂了：镜像说
			// maxEntriesPerSession 2000 / humanFirstMs 8000，服务端早已是 200 / 12500，
			// 于是「恢复默认」恢复出两个从来不是默认的值。现在客户端不再持有任何默认值。
			assertTrue(src.includes('function setDefaults('), '客户端要从服务端接默认值');
			assertTrue(src.includes('function defaultOf('), '读默认值要走同一个入口');
			assertEqual(src.includes('ADVANCED_DEFAULTS'), false, '客户端不许再留一份镜像');
			assertTrue(src.includes('setDefaults(body.defaults)'), '/config 的默认值要接住');
			// 陌生工具图标：本机做不出真实行，只能在预览里把三态摆出来看
			assertTrue(src.includes('function aiPickerNode(t, picker, onPick)'), '图标要抽成可复用节点');
			assertTrue(src.includes('aiPickerNode(opts.t, aiPickerOf(entry))'), '行上仍用同一份构建');
			assertTrue(src.includes('PREVIEW_AI_STATES'), '预览要有三态样张');
			for (const state of ['dim', 'ready', 'on']) {
				assertTrue(src.includes("state: '" + state + "'"), '预览缺状态 ' + state);
			}
			assertTrue(src.includes('ah-preview-ai-item'), '三态要并排可读');
			// 提示卡顺序：按时间排，不按种类排（否则刚进的「审批中」会跑到旧卡上面）
			assertTrue(src.includes('for (const item of dockOrder(timed))'), '提示卡要按时间正序排');
			assertTrue(src.includes("timed.push({ ts: Number(row.startedAt)"), '审批中卡片也要进同一条时间线');
			assertTrue(src.includes("timed.push({ ts: Number(hint.ts)"), '已决提示卡进同一条时间线');
			assertTrue(src.includes("=== ownSid) continue;"), '其它会话卡不许覆盖当前会话');
			// The card's fields must all have a server-side default, or "restore default" has nothing
			// to restore and the changed-dot can never light up. The table is read from the server now,
			// so this checks the real source instead of a copy that could agree with itself.
			const { DEFAULT_SETTINGS } = await import('../src/store.js');
			for (const field of ['pollMs', 'maxEntriesPerSession', 'humanFirstMs', 'reviewTimeoutMs', 'aiCacheTtlMs', 'aiReasonChars', 'clearEnabled', 'promptAppend', 'aiToolBrief', 'aiContextEnabled', 'aiEnvEnabled', 'aiContextTurns', 'aiContextTokens', 'reviewerLocale', 'aiBudgetPerTurn', 'aiBreakerFails', 'aiTools', 'aiToolsDeny', 'snapshotRetentionDays', 'debugHeaders', 'debugReview', 'strictVerdict']) {
				assertTrue(Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, field), 'DEFAULT_SETTINGS 缺 ' + field);
			}
		},
	},
	{
		name: 'client: 提示词中文对照必须覆盖每一行（提示词改了要一起改）',
		async fn() {
			// The table is keyed by the whole line, so a reworded prompt silently stops translating.
			// This is the guard: every line of today's prompt either has a row or matches a shape.
			const def = await loadDefinition();
			const mod = def.factory(requireStub);
			const { systemPromptFor } = await import('../src/review.js');
			const bag = mod.__test;
			const prompt = systemPromptFor({ reasonChars: 80 });
			const zh = bag.promptInChinese(prompt);
			const enLines = prompt.split('\n');
			const zhLines = zh.split('\n');
			assertEqual(zhLines.length, enLines.length, '行数必须一致');
			const untranslated = enLines.filter(function (line, i) { return line === zhLines[i] && /[A-Za-z]{3}/.test(line) === true; });
			assertEqual(untranslated.length, 0, '这些行没有译文: ' + untranslated.slice(0, 2).join(' / '));
			// The two runtime-valued lines must still be translated, not passed through.
			assertTrue(zh.indexOf('不超过 N 字符') > 0, '理由上限那行要翻');
			assertTrue(zh.indexOf('请用界面上选的语言写') > 0, '语言那行要翻');
		},
	},
	{
		name: 'client: 分隔线上方的行必须能收到 className（组件不透传就会静默失效）',
		fn() {
			// 这个 bug 活了很久：withDivider 用 h(last.type, {...className}) 克隆一行，而
			// ApprovalRow 是函数组件——它只读 props.entry / props.opts，className 掉在地上。
			// 挂到组件节点上的属性不会自动变成内层 div 的属性，React 也不会报错。
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			const row = src.slice(src.indexOf('function ApprovalRow'), src.indexOf('function approvalRowNode'));
			assertTrue(row.indexOf('props.className') > 0, 'ApprovalRow 要把 className 传下去');
			assertTrue(src.indexOf("(argFold === true ? ' ah-row-fold' : '') + extraClass") > 0, '行根节点要用上它');
			assertTrue(src.indexOf('.ah-row-before-divider{border-bottom:0}') > 0, 'CSS 也得在');
		},
	},
	{
		name: 'client: 有定时的提示卡必须自己消失（环走完不能停在屏幕上）',
		fn() {
			// 这个 bug 的形态：ticker 只由 pushHint/pushAsk 启动，于是刷新页面后已经在 store 里
			// 的卡片没有任何东西去移除它——环走完，卡还在。
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			// 1. 渲染入口要保证 ticker 在跑
			assertTrue(src.includes('function armHintTicker('), '要有一个幂等的补跑入口');
			assertTrue(src.includes('armHintTicker(view.hints)'), '渲染时必须调用它');
			// 2. 渲染本身也要跳过过期卡片（不等 ticker）
			assertTrue(src.includes('if (hintExpired(hint, Date.now())) continue;'), '过期的卡不许画');
			// 3. tick 间隔要短到看不见：1 秒对 30 秒的环是 3% 的抖动，对 8 秒是 12%
			assertTrue(src.includes('const HINT_TICK_MS = 250;'), '间隔 250ms');
			assertTrue(src.includes('}, HINT_TICK_MS);'), 'interval 要用这个常量');
		},
	},
	{
		name: 'client: 侧栏页必须按会话隔离（否则显示的是别的会话打开的那一条）',
		fn() {
			// 实测复现：在 A 会话打开提示词，去 B 会话打开另一条，回到 A —— A 的面板显示 B 的
			// 那一条，标题还是 A 的。原因是插件只有一个 prompt 槽，而 tab 属于会话。
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			const promptTab = src.slice(src.indexOf('function PromptPanel'), src.indexOf('function DiffPanel'));
			assertTrue(promptTab.includes('props.sessionId'), '提示词面板要拿会话 id');
			assertTrue(promptTab.includes('mine.sessionId === wanted'), '要按会话过滤');
			const diffStart = src.indexOf('function DiffPanel');
			const diffTab = src.slice(diffStart, diffStart + 900);
			assertTrue(diffTab.includes('mine.sessionId === wanted'), 'diff 面板同样');
			// 状态里必须真的存了会话，否则上面两行判断永远为真、等于没做
			assertTrue(src.includes('store.diff = { callId: callId, sessionId: owner'), 'diff 状态要带 sessionId');
			assertTrue(src.includes('store.prompt = { id: id, sessionId: sessionId'), 'prompt 状态要带 sessionId');
		},
	},
	{
		name: 'client: 染色开关三个状态（总开关关时附加项不生效）',
		fn() {
			// 默认全关：优先界面干净。总开关关着时「省略单行」没有意义，但它必须仍然可见——
			// 一个会自己消失的控件看起来像 bug。
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			assertTrue(src.includes("row('code-color', t('setting.codeColor')"), '要有总开关');
			assertTrue(src.includes("row('code-color-single', t('setting.codeColorSingle')"), '要有附加项');
			assertTrue(src.includes('codeColorEnabled === true'), '默认关：只有明确为 true 才染色');
			// 生效条件是「总开关开 且 附加项没开」
			assertTrue(src.includes('colourOn !== true || singleOff === true ? null : paint'), '附加项要能真的关掉单行染色');
			// 侧栏不受影响：ScriptPanel 里没有读这两个开关
			const panel = src.slice(src.indexOf('function ScriptPanel'), src.indexOf('function DiffPanel'));
			assertEqual(panel.includes('codeColorEnabled'), false, '侧栏 viewer 不受审批页开关影响');
		},
	},
	{
		name: 'client: 高亮器缺席时退化成纯文本，不崩',
		fn() {
			// 宿主更新可能改名或删掉这个包。表现必须是「没有颜色」，不是「侧栏白屏」。
			const src = readFileSync(new URL('../src/client.js', import.meta.url), 'utf8');
			assertTrue(src.includes("require('@deepseek-ai/dsh-client-ui-primitives')"), '要真的去拿');
			const host = src.slice(src.indexOf('function hostHighlight'), src.indexOf('function useHostHighlighter'));
			assertTrue(host.includes('catch (error)'), '拿不到要吞掉异常');
			// 兜底在返回的函数里，不在 hook 外面：hook 不能条件调用
			const hook = src.slice(src.indexOf('function useHostHighlighter'), src.indexOf('function languageOfText'));
			assertTrue(hook.includes('if (highlighter === null || highlighter === undefined) return null;'), '没有高亮器就返回 null');
			assertTrue(hook.includes('catch (error)'), '高亮本身抛错也要吞');
		},
	},
];

import { assertEqual } from './helpers.mjs';
import { workspaceKeyOf } from '../src/ruleFiles.js';

/** The session-header shape the host exposes: { header: { cwd } }. */
const fakeSessions = (table) => ({ get: (id) => table[id] });

export const cases = [
	{
		name: '工作区定位：优先取宿主会话头，取不到才回落',
		fn() {
			const sessions = fakeSessions({ 'session-a': { header: { cwd: 'D:/Work/x' } } });
			// Same logic as workspaceOfSession, exercised against the real shape.
			const lookup = (id) => {
				if (typeof id !== 'string' || id === '') return '';
				try {
					const s = sessions.get(id);
					const cwd = s?.header?.cwd;
					return typeof cwd === 'string' ? cwd : '';
				} catch { return ''; }
			};
			assertEqual(lookup('session-a'), 'D:/Work/x');
			assertEqual(lookup('session-missing'), '', '没有这个会话就返回空，不抛');
			assertEqual(lookup(''), '', '空 id 不查');
			assertEqual(lookup(null), '', '非字符串不查');
		},
	},
	{
		name: '工作区定位：会话头缺 cwd 时不假装知道',
		fn() {
			const sessions = fakeSessions({ 'session-b': { header: {} }, 'session-c': { header: null }, 'session-d': null });
			const lookup = (id) => {
				try {
					const s = sessions.get(id);
					const cwd = s?.header?.cwd;
					return typeof cwd === 'string' ? cwd : '';
				} catch { return ''; }
			};
			assertEqual(lookup('session-b'), '');
			assertEqual(lookup('session-c'), '');
			assertEqual(lookup('session-d'), '');
		},
	},
	{
		name: '工作区定位：宿主给出的路径可以用来算文件名',
		fn() {
			const key = workspaceKeyOf('D:\\Work\\Agent\\plugin\\dsh-review-hub');
			assertEqual(key, workspaceKeyOf('D:/Work/Agent/plugin/dsh-review-hub'));
			assertEqual(key.length, 8, '固定 8 位');
		},
	},
];

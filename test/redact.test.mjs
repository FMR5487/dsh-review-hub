import { assertEqual, assertTrue } from './helpers.mjs';
import { redactText } from '../src/evidence.js';

/** Every shape a real command line carries a credential in. */
const LEAKS = [
	'curl -H "Authorization: Bearer abc123def456ghi789" https://x',
	'curl -H "Authorization: Basic dXNlcjpwYXNzd29yZA==" https://x',
	'mysql --password hunter2 -u root',
	'curl "https://api.example.com/v1?api_key=abcdef123456"',
	'curl "https://api.example.com/v1?access_token=xyz789"',
	'git clone https://user:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/x/y',
	'AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE aws s3 ls',
	'export OPENAI_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz',
	'curl -H "xoxb-123456789012-abcdefghij" https://slack',
	'psql "postgres://admin:s3cretP%40ss@db.internal:5432/app"',
	'redis-cli -a myredispassword PING',
	'curl -H "X-Api-Key: 9f8e7d6c5b4a3210" https://x',
	'-----BEGIN RSA PRIVATE KEY-----\nMIIEow...\n-----END RSA PRIVATE KEY-----',
	'node -e "process.env.SECRET_TOKEN=\'abc123def\'"',
	'token=abc.def.ghi',
];

export const cases = [
	{
		name: '脱敏：命令行里的凭据形状全部被抹掉',
		fn() {
			const missed = [];
			for (const line of LEAKS) {
				const out = redactText(line);
				// The whole point: something must have been replaced.
				if (out === line) missed.push(line);
			}
			assertEqual(missed.length, 0, '这些都没被脱敏:\n  ' + missed.join('\n  '));
		},
	},
	{
		name: '脱敏：抹掉之后不留下半截凭据',
		fn() {
			const out = redactText('curl -H "Authorization: Bearer abc123def456ghi789" https://x');
			assertTrue(out.includes('abc123def456ghi789') === false, '令牌本体不能留: ' + out);
			assertTrue(out.includes('[redacted]') === true, '要留下被抹掉的痕迹: ' + out);
		},
	},
	{
		name: '脱敏：普通文本不被误伤',
		fn() {
			const plain = [
				'git status',
				'cd /d/Work/Agent/plugin/dsh-review-hub',
				'node test/run.mjs',
				'echo "hello world"',
				'rem 注释：这里没有凭据',
				'npm run build -- --outDir dist',
			];
			for (const line of plain) assertEqual(redactText(line), line, '不该改动: ' + line);
		},
	},
	{
		name: '脱敏：私钥整块被替换，不留下密钥主体',
		fn() {
			const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----';
			const out = redactText(pem);
			assertTrue(out.includes('MIIEowIBAAKCAQEA') === false, '密钥主体不能留: ' + out);
		},
	},
];

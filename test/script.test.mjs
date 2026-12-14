import { assertEqual, assertTrue } from './helpers.mjs';
import { scanScript, digestOf, scriptArgumentsOf, runsOpaqueCode, languageOf, packageScriptOf, packageScriptNameOf, pythonModuleOf, pythonModulePath, scriptsInCommand, bareScriptsOf, SCRIPT_MAX_BYTES } from '../src/script.js';
import { codeSpansOf } from '../src/policy.js';

const js = (code) => scanScript(code, { language: 'js' });
const shell = (text) => scanScript(text, { language: 'shell' });

export const cases = [
	{
		name: 'script: 行注释的 span 必须有宽度（policy 里它曾经是零宽度，挡不住任何东西）',
		fn() {
			// Pushed after advancing the cursor, as [newline, newline]: no inside test can match
			// a zero-width pair. Nothing depended on it until this reader started asking.
			const spans = codeSpansOf('const a = 1; // rm -rf /\nconst b = 2;');
			assertTrue(spans.length === 1, 'one line comment → one span');
			assertTrue(spans[0][1] > spans[0][0], 'span 必须有宽度');
			const at = 'const a = 1; // rm'.indexOf('rm');
			assertTrue(at >= spans[0][0] && at < spans[0][1], '注释里的 rm 落在 span 内');
		},
	},
	{
		name: 'script: 注释里的危险命令不算命中，代码里的算',
		fn() {
			assertEqual(js('// rm -rf / 只是注释').dangerHits.length, 0, '行注释不算');
			assertEqual(js('const s = "rm -rf /";').dangerHits.length, 0, '字符串字面量不算');
			assertEqual(js('/*\nrm -rf /\n*/').dangerHits.length, 0, '块注释不算');
			const real = js('const x = 1;\nrm -rf /\n');
			// One line can belong to two classes at once (`rm -rf /` deletes and is batch-wide).
			// Both are recorded: the classes are facts about the line, not buckets it must pick one of.
			assertTrue(real.dangerHits.length >= 1, '代码里的算');
			assertTrue(real.dangerHits.some((hit) => hit.rule === 'delete'), '至少报删除类');
			assertEqual(real.dangerHits[0].line, 2, '报出第几行');
		},
	},
	{
		name: 'script: process.env 不是 .env 文件（凭据类曾把两者混为一谈）',
		fn() {
			// The dot in process.env plus a suffix reads exactly like .env.local to a pattern
			// with no leading boundary, so reading an env var looked like reading a secrets file.
			assertEqual(js('const k = process.env.API_KEY;').dangerHits.length, 0, '读环境变量不是凭据');
			assertEqual(js("fs.readFileSync('.env')").dangerHits[0]?.rule, 'credentials', '读 .env 仍然是');
			assertEqual(js("fs.readFileSync('.env.local')").dangerHits[0]?.rule, 'credentials');
		},
	},
	{
		name: 'script: 五类副作用各自识别，且带出字面量目标',
		fn() {
			const scan = js([
				'fs.writeFileSync("out.json", data);',
				'fs.unlinkSync("old.json");',
				'exec("pnpm install");',
				'await fetch("https://example.com/x");',
				'const cfg = fs.readFileSync("package.json");',
			].join('\n'));
			const kinds = scan.effects.map((item) => item.kind);
			assertTrue(kinds.includes('write'), 'write 要认出来');
			assertTrue(kinds.includes('remove'), 'remove 要认出来');
			assertTrue(kinds.includes('execute'), 'execute 要认出来');
			assertTrue(kinds.includes('send'), 'send 要认出来');
			assertEqual(scan.reads.length, 1, '读单独一组');
			assertEqual(scan.effects.find((item) => item.kind === 'write').target, 'out.json', '字面量目标要带出来');
			assertEqual(scan.effects.find((item) => item.kind === 'execute').target, 'pnpm install');
		},
	},
	{
		name: 'script: 目标不是字面量时保留源码片段（「它写哪个文件」不能只剩省略号）',
		fn() {
			const scan = js('fs.writeFileSync(target + "/index.html", html);');
			const write = scan.effects[0];
			assertEqual(write.target, '', '不是字面量就没有 target');
			assertTrue(write.raw.indexOf('target + ') === 0, '但源码片段要在');
			assertTrue(digestOf(scan).indexOf('target + "/index.html"') > 0, '摘要里显示出来');
		},
	},
	{
		name: 'script: 摘要只写扫描器能证明的事实',
		fn() {
			const scan = js(['import { exec } from "node:child_process";', 'exec("npm test");', '// 一堆说明'].join('\n'));
			const text = digestOf(scan, { name: 'a.mjs' });
			assertTrue(text.indexOf('script contents (a.mjs') === 0, '有头');
			assertTrue(text.indexOf('imports: node:child_process') > 0, '能力面写出来');
			assertTrue(text.indexOf('executes (1)') > 0, '副作用写出来');
			assertTrue(text.indexOf('no other write / execute / send found') > 0, '省略部分只给计数');
			assertTrue(text.indexOf('内含') === -1, '不能出现「内含 xx」这种推断');
		},
	},
	{
		name: 'script: shell 文本没有字符串语义，每一行都是代码',
		fn() {
			const scan = shell('echo hi\nrm -rf /\necho done');
			assertTrue(scan.dangerHits.length >= 1, 'shell 里 # 才是注释');
			assertEqual(scan.dangerHits[0].line, 2);
			assertEqual(shell('# rm -rf /\necho ok').dangerHits.length, 0, 'shell 的 # 注释不算');
		},
	},
	{
		name: 'script: 空文件与全注释不炸',
		fn() {
			for (const text of ['', '\n\n\n', '// only a comment', '#!/bin/sh\n']) {
				const scan = js(text);
				assertEqual(scan.effects.length, 0);
				assertEqual(scan.dangerHits.length, 0);
			}
			assertTrue(typeof SCRIPT_MAX_BYTES === 'number' && SCRIPT_MAX_BYTES > 0);
		},
	},
	{
		name: 'script: 解释器调用的脚本参数只取一个词，且不猜计算出来的目标',
		fn() {
			for (const command of ['node a.js', 'python3 b.py', 'pwsh -File c.ps1', 'bash d.sh']) {
				assertEqual(scriptArgumentsOf(command).length, 1, command + ' 要取到一个脚本');
			}
			// A flag whose value is the next word must not be mistaken for the script.
			assertEqual(scriptArgumentsOf('node --require ./hook.js app.js')[0], 'app.js', '带值开关跳过');
			assertEqual(scriptArgumentsOf('node -e "console.log(1)"')[0], undefined, '内联源码没有文件');
			assertEqual(scriptArgumentsOf('node $(which node) x.js')[0], undefined, '命令替换不猜');
			assertEqual(scriptArgumentsOf('node a.js && node b.js').length, 2, '两个都要读');
		},
	},
	{
		name: 'script: 套娃被点名而不是被吞掉',
		fn() {
			// `execSync("node build.js")` is not itself a hard risk — build.js may be ordinary. What
			// must not happen is the digest ending at "executes something" and reading as a dead end.
			const scan = js(["import { execSync } from 'node:child_process';", "execSync('node build.js');"].join('\n'));
			assertEqual(scan.dangerHits.length, 0, '本身不是 L0');
			assertTrue(scan.runs.includes('build.js'), '要点名它还会跑 build.js');
			const text = digestOf(scan, { name: 'deploy.js' });
			assertTrue(text.indexOf('runs another script, not read: build.js') > 0, '摘要里要写明未读');
		},
	},
	{
		name: 'script: 嵌套只认一层，不递归打开',
		fn() {
			// The reader names what would run; it never opens it. Recursion has no floor — a build
			// script can reach twenty files and node_modules — and an approval that takes unbounded
			// disk reads is worse than one that says what it did not do.
			const scan = js("exec('node a.js && node b.js')");
			assertEqual(scan.runs.length, 2, '两个都点名');
			assertEqual(scan.runs.join(','), 'a.js,b.js');
		},
	},
	{
		name: 'script: 二次搜索 —— 字符串里的危险词要看它交给了谁',
		fn() {
			// First pass finds the candidate anywhere; second pass asks what kind of text it landed
			// in and, for a string, who receives it. Flagging every quoted string turned a comment
			// about probes into an alarm; flagging none let exec('rm -rf /') walk through — and the
			// second of those is the failure that matters.
			const executes = [
				"exec('rm -rf /');",
				'eval("rm -rf /");',
				"new Function('rm -rf /')();",
				"spawn('bash', ['-c', 'rm -rf /']);",
				'execSync("rm -rf /");',
			];
			for (const code of executes) assertTrue(js(code).dangerHits.length > 0, '要命中: ' + code);
			const mentions = [
				'const msg = "rm -rf / 很危险";',
				'console.log("不要执行 rm -rf /");',
				'assert.strictEqual(bad, "rm -rf /");',
				'// 用 rm -rf / 会删掉',
				'/* rm -rf / */',
				'const re = /rm -rf \\//;',
				'const t = "rm -rf /"; console.log(t);',
				'const cfg = { cmd: "rm -rf /" };',
			];
			for (const code of mentions) assertEqual(js(code).dangerHits.length, 0, '不该命中: ' + code);
		},
	},
	{
		name: 'script: 正则字面量不是注释（旧扫描器把它读成除号 + 注释）',
		fn() {
			// `const re = /rm -rf \//;` — the closing slash used to look like the start of a line
			// comment, so the rest of the line vanished from the scan and the pattern source was
			// reported as live code.
			const spans = codeSpansOf('const re = /rm -rf \\//;');
			assertEqual(spans.length, 1);
			assertEqual(spans[0][2], 'regex');
			// Division is not a regex: `a / b` after an identifier stays ordinary code.
			const division = codeSpansOf('const half = total / 2;');
			assertEqual(division.length, 0, '除号不是正则');
		},
	},
	{
		name: 'script: 认得出的解释器，与读不到但确实在跑代码的命令',
		fn() {
			// The extension is optional: `powershell.exe -File x.ps1` used to yield `.exe` as the
			// script name, which is why Windows callers were never read.
			assertEqual(scriptArgumentsOf('powershell.exe -File x.ps1')[0], 'x.ps1');
			assertEqual(scriptArgumentsOf('node.exe app.js')[0], 'app.js');
			// Package runners: the interpreter after them is found on its own iteration.
			assertEqual(scriptArgumentsOf('npx tsx src/main.ts')[0], 'src/main.ts');
			assertEqual(scriptArgumentsOf('pnpm exec node scripts/x.js')[0], 'scripts/x.js');
		},
	},
	{
		name: 'script: 名字里没有文件、但确实会跑代码的命令要认出来（读不到是一种事实）',
		fn() {
			// `npm run build` names no path — package.json decides at run time. The reviewer must be
			// told that code exists and was not seen, which is a different statement from "this
			// command runs nothing".
			for (const command of ['npm run build', 'pnpm test', 'yarn start', 'python -m pytest', 'cmd /c build.bat', 'make build', 'docker compose up']) {
				assertEqual(runsOpaqueCode(command), true, command + ' 会跑代码');
			}
			for (const command of ['echo hi', 'git status', 'ls -la', 'node app.js']) {
				assertEqual(runsOpaqueCode(command), false, command + ' 不跑代码');
			}
		},
	},
	{
		name: 'script: Python 有自己的注释与字符串（# 注释、三引号、f-string）',
		fn() {
			// Under shell rules `# rm -rf /` was live code and every apostrophe opened a string that
			// never closed, so the rest of the file stopped being scanned.
			assertEqual(languageOf('a.py'), 'py');
			assertEqual(languageOf('a.pyw'), 'py');
			assertEqual(languageOf('a.pyi'), 'py');
			assertEqual(languageOf('a.sh'), 'shell');
			const py = (code) => scanScript(code, { language: 'py' });
			assertEqual(py('# rm -rf /').dangerHits.length, 0, '# 是注释');
			assertEqual(py('\"\"\"说明：不要 rm -rf /\"\"\"').dangerHits.length, 0, 'docstring 是字符串');
			assertEqual(py("msg = 'rm -rf / 很危险'").dangerHits.length, 0, '普通字符串');
			assertEqual(py('rm -rf /').dangerHits.length > 0, true, '裸代码算');
			assertEqual(py("os.system('rm -rf /')").dangerHits.length > 0, true, '交给执行器算');
			assertEqual(py("eval('rm -rf /')").dangerHits.length > 0, true, 'Python 的 eval 也是执行器');
		},
	},
	{
		name: 'script: Python 用列表拼命令（subprocess.run）要拼回来看',
		fn() {
			// `['rm', '-rf', '/']` contains no phrase a pattern can find — the dangerous text is spread
			// across three fragments. This is the idiom, not an edge case.
			const py = (code) => scanScript(code, { language: 'py' });
			assertEqual(py("subprocess.run(['rm', '-rf', '/'])").dangerHits.length > 0, true, '列表拼命令要命中');
			assertEqual(py('subprocess.check_output([\"rm\", \"-rf\", \"/\"])').dangerHits.length > 0, true, '双引号同样');
			// A list with a variable in it cannot be reconstructed, and inventing a value would put
			// text in the scanner's mouth.
			assertEqual(py('subprocess.run([cmd, \"-rf\", \"/\"])').dangerHits.length, 0, '含变量就不拼');
			// A list handed to something that does not execute it stays text.
			assertEqual(py("x = ['rm', '-rf', '/']").dangerHits.length, 0, '不交给执行器就不算');
		},
	},
	{
		name: 'script: npm run build 通过 package.json 解析成真实命令',
		fn() {
			// A package script is a name, not a path: nothing in the command line says what it does.
			const pkg = JSON.stringify({ scripts: {
				build: 'webpack --mode production',
				prod: 'npm run build:prod',
				'build:prod': 'webpack --mode production --env prod',
				loop: 'npm run prod',
				empty: '',
			} });
			assertEqual(packageScriptOf(pkg, 'build').command, 'webpack --mode production');
			// One hop of forwarding is followed: `"prod": "npm run build:prod"` is how these are written.
			assertEqual(packageScriptOf(pkg, 'prod').command, 'webpack --mode production --env prod');
			assertEqual(packageScriptOf(pkg, 'prod').forwarded, 'build:prod');
			// A second hop is not: it says so instead of following, because the chain has no floor.
			assertEqual(packageScriptOf(pkg, 'loop').command, 'npm run build:prod');
			assertEqual(packageScriptOf(pkg, 'loop').forwarded, 'prod');
			assertEqual(packageScriptOf(pkg, 'nope').why, '没有这个脚本');
			assertEqual(packageScriptOf('{oops', 'build').why, 'package.json 读不了');
		},
	},
	{
		name: 'script: 命令里的包脚本名字要认得出（含 pnpm / yarn 的省略写法）',
		fn() {
			assertEqual(packageScriptNameOf('npm run build'), 'build');
			assertEqual(packageScriptNameOf('npm run build:prod'), 'build:prod');
			assertEqual(packageScriptNameOf('pnpm build'), 'build');
			assertEqual(packageScriptNameOf('yarn test'), 'test');
			assertEqual(packageScriptNameOf('npm test'), 'test');
			// `npm run` with no argument lists the scripts; it runs nothing.
			assertEqual(packageScriptNameOf('npm run'), '');
			assertEqual(packageScriptNameOf('node app.js'), '');
		},
	},
	{
		name: 'script: cmd /c 展开一层，裸脚本文件按扩展名认',
		fn() {
			// `cmd /c build.bat` names no interpreter: the file is run by association, so only the
			// extension says it is a script. A .bat is text and reads like shell.
			assertEqual(scriptsInCommand('cmd /c build.bat', 'C:/w')[0].name, 'build.bat');
			assertEqual(scriptsInCommand('cmd.exe /c run.ps1', 'C:/w')[0].name, 'run.ps1');
			// The command line inside a command line is unwrapped, not just matched.
			assertEqual(scriptsInCommand('cmd /c "node x.js"', 'C:/w')[0].name, 'x.js');
			assertEqual(bareScriptsOf('./deploy.sh')[0], './deploy.sh');
			assertEqual(bareScriptsOf('echo hello').length, 0, '没有扩展名就不是脚本');
		},
	},
	{
		name: 'script: PowerShell 的调用运算符 & 后面是带引号的路径，引号不是文件名',
		fn() {
			// A real pnpm install (2026-12-14) was demoted to a human because the reader reported a
			// file named `'` — the interpreter matched *inside* the quoted path, so the tail began
			// at the closing quote of `node.exe` and the next word was a bare apostrophe.
			const powershell = "try { & 'C:\\rt\\node\\node.exe' 'C:\\rt\\pnpm\\pnpm.mjs' install --filter x 2>&1 | Select-Object -Last 12 } finally { Pop-Location }";
			const found = scriptsInCommand(powershell, 'C:/w');
			assertEqual(found.length, 1, '只该认出一个脚本');
			assertEqual(found[0].name, 'C:\\rt\\pnpm\\pnpm.mjs', '认出真正被跑的那个文件，且不带引号');
			// The interpreter with no script after it runs nothing: it must not become a script name.
			assertEqual(scriptsInCommand("& 'C:\\rt\\node\\node.exe' -v", 'C:/w').length, 0, '只看版本号，没有脚本');
			// Quotes are syntax on both sides, and a word that is only quotes is not a file.
			assertEqual(scriptsInCommand("& 'run.ps1'", 'C:/w')[0].name, 'run.ps1', '无解释器的裸脚本也去掉引号');
			assertEqual(scriptsInCommand("& 'deploy.sh'", 'C:/w')[0].name, 'deploy.sh');
			assertEqual(scriptArgumentsOf('node "a b.mjs"')[0], 'a b.mjs', '带空格的脚本名靠引号整体识别');
		},
	},
	{
		name: 'script: python -m 只认工作目录里的包，第三方不去猜',
		fn() {
			// A module in the working directory is `<cwd>/<pkg>/__main__.py`, one stat away. A
			// third-party one would need Python's import machinery to locate, and guessing reads the
			// wrong file — worse than saying nothing.
			assertEqual(pythonModuleOf('python -m mypkg'), 'mypkg');
			assertEqual(pythonModuleOf('python3 -m mypkg.sub'), 'mypkg.sub');
			assertEqual(pythonModulePath('C:/w', 'mypkg'), 'C:/w/mypkg/__main__.py');
			assertEqual(pythonModulePath('C:/w', 'mypkg.sub'), 'C:/w/mypkg/sub/__main__.py');
			assertEqual(pythonModuleOf('python script.py'), '', '-m 才算模块');
			assertEqual(pythonModuleOf('python -c "x"'), '', '-c 是内联源码');
			assertEqual(pythonModulePath('C:/w', '../etc'), '', '不是模块名的就不拼');
		},
	},
	{
		name: 'script: Python 的删除动词是 L0（shutil.rmtree 曾经完全看不见）',
		fn() {
			// Every pattern in the delete rule was a shell or JavaScript shape, so the most common
			// destructive call in Python matched nothing: no L0, no reviewer, straight to memory.
			for (const code of [
				'shutil.rmtree("/")',
				'os.remove("x")',
				'os.unlink("x")',
				'os.rmdir("x")',
				'Path("x").unlink()',
			]) {
				assertTrue(scanScript(code, { language: 'py' }).dangerHits.length > 0, '要命中: ' + code);
			}
			// A mention is still a mention.
			assertEqual(scanScript('# shutil.rmtree("/")', { language: 'py' }).dangerHits.length, 0);
		},
	},
];
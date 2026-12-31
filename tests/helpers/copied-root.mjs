/*
 * プロジェクトの写しを tmp/ の下に作り、そこから main.mjs を起動する。
 *
 * 根はファイルの場所で決まるので、写しでは、写しの _data が「本番の置き場」になる。
 * 本番のときだけの動きを、本物の _data・_backup・_secrets に触れずに確かめるために使う。
 *
 * 【8787 は写しでも本物である】
 * 空きポートを必ず渡す。AICHAT_* は全部外してから、要るものだけを渡す。
 * 写しは本番と判定されて LAN にも開くので、使い終わったら必ず止める。
 */
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 写しを作り、根のパスを返す */
export function copyRoot() {
	const tmp = join(ROOT, 'tmp');
	mkdirSync(tmp, { recursive: true });
	const root = mkdtempSync(join(tmp, 'copied-root-'));
	for (const name of ['server', 'client', 'scripts', 'web']) {
		cpSync(join(ROOT, 'src', name), join(root, 'src', name), { recursive: true });
	}
	return root;
}

/** 写しを消す。止めた直後はファイルが掴まれていることがある */
export function removeRoot(root) {
	rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
}

/** 空いているポート */
export function freePort() {
	return new Promise((done, fail) => {
		const probe = createServer();
		probe.on('error', fail);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});
}

/** AICHAT_* を全部外した環境変数に、渡したものだけを足す */
export function cleanEnv(extra = {}) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('AICHAT_')));
	return { ...env, ...extra };
}

/**
 * 写しの main.mjs を起動する。
 *
 * @returns {Promise<{ base: string, output: () => string, waitFor: (pattern: RegExp) => Promise<string>, stop: () => Promise<void> }>}
 */
export async function startCopied(root, { env = {}, args = [] } = {}) {
	const port = await freePort();
	const inside = (path, base) => resolve(path).toLowerCase().startsWith((resolve(base) + sep).toLowerCase());
	if (port === 8787 || !inside(root, join(ROOT, 'tmp'))) throw new Error('写しの外では起動しない');
	if (env.AICHAT_DATA && !inside(env.AICHAT_DATA, root)) throw new Error('写しの外の置き場では起動しない');

	// 本番は node で動く。bun は ipv6Only を守らず、本番の 2 つの待ち受けを同じポートで開けない
	const child = spawn('node', [join(root, 'src', 'server', 'main.mjs'), ...args], {
		cwd: root,
		env: cleanEnv({ ...env, AICHAT_PORT: String(port) }),
		stdio: ['ignore', 'pipe', 'pipe'],
		windowsHide: true,
	});
	let output = '';
	for (const stream of [child.stdout, child.stderr]) {
		stream.setEncoding('utf8');
		stream.on('data', (chunk) => { output += chunk; });
	}
	// 後片付けが走らずに試験が終わっても、LAN に開いたまま残さない
	const kill = () => child.kill();
	process.once('exit', kill);
	const exited = new Promise((done) => child.once('exit', done)).then(() => process.off('exit', kill));
	return {
		base: `http://127.0.0.1:${port}`,
		output: () => output,
		exited,
		async waitFor(pattern) {
			for (const limit = Date.now() + 15000; Date.now() < limit;) {
				if (pattern.test(output)) return output;
				await new Promise((done) => setTimeout(done, 50));
			}
			throw new Error(`${pattern} が出ませんでした:\n${output}`);
		},
		async stop() {
			if (child.exitCode === null) child.kill();
			await exited;
		},
	};
}

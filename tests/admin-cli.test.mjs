import './helpers/no-proxy-env.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { prepareTestDb } from './helpers/prepare-db.mjs';
import { installTestAdmin, LOCAL_VALUE } from './helpers/admin.mjs';
import { withId } from './helpers/cli-args.mjs';

/*
 * CLI (node 版・Rust 版) の管理者トークン (i261124-02)。
 *
 * サーバーはこのプロセスの中に立てる。ポートは自動割当で、本番は触らない。
 * 探す順 (--admin-token → 環境変数 → ファイル) と、ほかの API には付けないこと、
 * 接続先が別のホストならファイルの値を送らないことを、2 本の実装で同じに確かめる。
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const win = process.platform === 'win32';
const DATA = join(root, 'tmp', '_data', 'unit-admin-cli');
const EXE = join(root, 'target', win ? 'aichat-rs.exe' : 'aichat-rs');
const NODE_CLI = join(root, 'src', 'client', 'chat.mjs');
const SECRET_FILE = join(root, '_secrets', 'admin.token');

process.env.AICHAT_NO_EXIT = '1';
await prepareTestDb(DATA);

const { startServers, stopServers } = await import('../src/server/server.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');

let servers;
let base;
let admin;

before(async () => {
	admin = await installTestAdmin(join(DATA, 'admin'));
	servers = await startServers(0, ['127.0.0.1']);
	base = `http://127.0.0.1:${servers[0].address().port}`;
});

after(async () => {
	if (servers) await stopServers(servers);
});

const RUNNERS = [
	{ name: 'Rust 版', file: EXE, prefix: [], missing: existsSync(EXE) ? null : 'aichat-rs.exe が無い' },
	{ name: 'node 版', file: process.execPath, prefix: [NODE_CLI], missing: null },
];

/** CLI を起こして終わるまで待つ。環境変数の管理者トークンは、渡したときだけ入れる */
function runCli(runner, args, { env = {}, limitMs = 15_000 } = {}) {
	return new Promise((resolve) => {
		const childEnv = { ...process.env, ...env };
		if (!('AICHAT_ADMIN_TOKEN' in env)) delete childEnv.AICHAT_ADMIN_TOKEN;
		const child = spawn(runner.file, [...runner.prefix, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
		let out = '';
		child.stdout.on('data', (b) => (out += b));
		child.stderr.on('data', (b) => (out += b));
		const timer = setTimeout(() => {
			child.kill();
			resolve({ finished: false, code: null, out });
		}, limitMs);
		child.once('exit', (code) => {
			clearTimeout(timer);
			resolve({ finished: true, code, out });
		});
	});
}

const common = () => ['--url', base, '--access-token', TEST_ACCESS_TOKEN];

for (const runner of RUNNERS) {
	describe(`管理者トークン (${runner.name})`, () => {
		// 本番のファイルや、ほかの値が紛れ込んでいると、「見つからない」の試験にならない
		const guard = (t) => {
			if (runner.missing) return t.skip(runner.missing);
			if (existsSync(SECRET_FILE)) return t.skip(`${SECRET_FILE} があるため`);
			return false;
		};

		test('トークンが無いと、送らずに終了コード 1', async (t) => {
			if (guard(t) !== false) return;
			const res = await runCli(runner, [...withId(['shutdown', '--yes'], 'probe'), ...common()]);
			assert.equal(res.code, 1, res.out);
			assert.match(res.out, /管理者トークンが見つかりません/);
			assert.match(res.out, /AICHAT_ADMIN_TOKEN/);
		});

		test('--admin-token が通り、環境変数も通る', async (t) => {
			if (guard(t) !== false) return;
			const byOption = await runCli(runner, [...withId(['shutdown', '--yes'], 'probe'), ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(byOption.code, 0, byOption.out);
			assert.match(byOption.out, /終了コード 0 で終了します/);

			const byEnv = await runCli(runner, [...withId(['restart', '--yes'], 'probe'), ...common()], { env: { AICHAT_ADMIN_TOKEN: LOCAL_VALUE } });
			assert.equal(byEnv.code, 0, byEnv.out);
			assert.match(byEnv.out, /終了コード 1 で終了します/);
		});

		test('違う値は 403 で、終了コード 1', async (t) => {
			if (guard(t) !== false) return;
			const res = await runCli(runner, [...withId(['shutdown', '--yes'], 'probe'), ...common(), '--admin-token', 'wrong']);
			assert.equal(res.code, 1, res.out);
			assert.match(res.out, /403/);
		});

		test('発行・一覧・取り消し。値は発行のときだけ出る', async (t) => {
			if (guard(t) !== false) return;
			const name = `cli-${runner.name === 'node 版' ? 'node' : 'rust'}`;
			const made = await runCli(runner, ['admin', 'token', 'new', name, '--remote', ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(made.code, 0, made.out);
			assert.match(made.out, /別の PC から使える/);
			const value = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(made.out)?.[1];
			assert.ok(value, `値が出ていない: ${made.out}`);

			const list = await runCli(runner, ['admin', 'token', 'list', ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(list.code, 0, list.out);
			assert.ok(list.out.includes(name));
			assert.ok(!list.out.includes(value), '一覧に値が出た');

			const revoked = await runCli(runner, ['admin', 'token', 'revoke', name, ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(revoked.code, 0, revoked.out);
			assert.match(revoked.out, /取り消しました/);
		});

		test('--out は値を標準出力に出さず、ファイルがあれば上書きしない', async (t) => {
			if (guard(t) !== false) return;
			const file = join(DATA, `out-${runner.name === 'node 版' ? 'node' : 'rust'}.txt`);
			rmSync(file, { force: true });
			const name = `out-${runner.name === 'node 版' ? 'node' : 'rust'}`;
			const made = await runCli(runner, ['admin', 'token', 'new', name, '--out', file, ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(made.code, 0, made.out);
			const value = readFileSync(file, 'utf8').trim();
			assert.match(value, /^[0-9a-f-]{36}$/);
			assert.ok(!made.out.includes(value), '標準出力に値が出た');

			const again = await runCli(runner, ['admin', 'token', 'new', `${name}-2`, '--out', file, ...common(), '--admin-token', LOCAL_VALUE]);
			assert.equal(again.code, 1, again.out);
			assert.equal(readFileSync(file, 'utf8').trim(), value, '上書きした');
		});

		test('使い方の誤りは終了コード 2', async (t) => {
			if (guard(t) !== false) return;
			assert.equal((await runCli(runner, ['admin', 'oops', ...common()])).code, 2);
			assert.equal((await runCli(runner, ['admin', 'token', 'new', ...common()])).code, 2);
		});

		test('接続先が別のホストなら、ファイルの値を読まず、送らない', async (t) => {
			if (guard(t) !== false) return;
			// 受けたものを数えるだけのサーバー。別のホストへ出ていれば、ここに届く
			const seen = [];
			const spy = createServer((req, res) => {
				seen.push({ url: req.url, headers: req.headers });
				res.writeHead(403, { 'Content-Type': 'application/json' }).end('{}');
			});
			await new Promise((resolve) => spy.listen(0, '127.0.0.1', resolve));
			try {
				mkdirSync(dirname(SECRET_FILE), { recursive: true });
				writeFileSync(SECRET_FILE, `${LOCAL_VALUE}\n`);
				// 末尾のドットは、同じ localhost でも「別のホスト名」に見える
				const url = `http://localhost.:${spy.address().port}`;
				const res = await runCli(runner, [...withId(['shutdown', '--yes'], 'probe'), '--url', url]);
				assert.equal(res.code, 1, res.out);
				assert.match(res.out, /別の PC/);
				assert.ok(!seen.some((r) => r.url.startsWith('/api/admin/')), 'よそのサーバーへ送った');
				assert.ok(!seen.some((r) => Object.values(r.headers).some((v) => String(v).includes(LOCAL_VALUE))), 'local の値が出た');
			} finally {
				rmSync(dirname(SECRET_FILE), { recursive: true, force: true });
				await new Promise((resolve) => spy.close(resolve));
			}
		});

		test('ほかの API には管理者トークンを付けない', async (t) => {
			if (guard(t) !== false) return;
			const seen = [];
			const spy = createServer((req, res) => {
				seen.push(req.headers);
				res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"connectors":[],"messages":[],"rooms":[]}');
			});
			await new Promise((resolve) => spy.listen(0, '127.0.0.1', resolve));
			try {
				await runCli(runner, ['who', '--url', `http://127.0.0.1:${spy.address().port}`, '--admin-token', LOCAL_VALUE]);
				assert.ok(seen.length > 0, 'who がサーバーに届いていない');
				assert.ok(seen.every((h) => h['x-aichat-admin-token'] === undefined), 'ほかの API に付いた');
			} finally {
				await new Promise((resolve) => spy.close(resolve));
			}
		});
	});
}

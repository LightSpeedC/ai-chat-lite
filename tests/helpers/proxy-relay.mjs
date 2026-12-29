/*
 * CLI がプロキシを通るときの試験 (tests/client-proxy*.test.mjs)で共有する部品。
 *
 * 中継はこの中に小さく立てる。相手の名前 (server.example)は引けない名前で、中継が
 * 受けて答える。手元で名前を引いていれば繋がらないので、引いていないことも分かる。
 */
import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMaintenanceHandler } from '../../src/server/maintenance-handler.mjs';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const EXE = join(root, 'target', process.platform === 'win32' ? 'aichat-rs.exe' : 'aichat-rs');
export const CLIENT = join(root, 'src', 'client', 'chat.mjs');
const FAST = pathToFileURL(join(root, 'tests', 'helpers', 'fast-timers.mjs')).href;
const FAST_READ = pathToFileURL(join(root, 'tests', 'helpers', 'fast-read.mjs')).href;
/** 置き場。3 本を同時に流しても、互いに消し合わないように分ける */
export const DATA = join(root, 'tmp', '_data', `unit-client-proxy-${process.pid}`);

/** 認証の値。どの出力にも出てはいけない。% の符号・元の値・Basic の値の 3 通りを見る */
const USER = 'himitsu-user';
const PASS = 'himitsu:pa/ss';
export const USERINFO = 'himitsu-user:himitsu%3Apa%2Fss';
export const BASIC = Buffer.from(`${USER}:${PASS}`, 'utf8').toString('base64');
export const SECRETS = [USER, PASS, 'himitsu', BASIC, '127.0.0.1', 'proxy-himitsu'];

/** CLI 1 回の上限。粘る試験 (Rust 版は本当に 60 秒待つ)だけ長くする */
const RUN_LIMIT_MS = 40_000;
export const SLOW_LIMIT_MS = 150_000;

/** 繋ぐ相手。引けない名前なので、中継を通らなければ必ず失敗する */
export const HOST = 'server.example:8787';
export const TARGET = `http://${HOST}`;

export const CLIS = [
	{ name: 'node 版', isNode: true, cmd: process.execPath, pre: ['--import', FAST, CLIENT], skip: false },
	{ name: 'Rust 版', isNode: false, cmd: EXE, pre: [], skip: existsSync(EXE) ? false : 'aichat-rs が無い (先にビルドしてください)' },
];

/** 黙った相手を見切るまでの上限も縮めた CLI。Rust 版は縮める口が無いので、本当に待つ */
export const withFastRead = (cli) => (cli.isNode ? { ...cli, pre: ['--import', FAST_READ, ...cli.pre] } : cli);

/** 試験を並べて流す数。CLI を起こすのは重いので、起こしすぎない */
export const LANES = 5;

// --- 中継 ---

export const reply = (status, type, body) =>
	`HTTP/1.1 ${status}\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
export const json = (value, status = '200 OK') => reply(status, 'application/json; charset=utf-8', JSON.stringify(value));
export const html = (status) => reply(status, 'text/html', `<html><body>${status} proxy-himitsu.example</body></html>`);

/** 途中で切れた応答。長さは 500 と書いてあるのに、足りない */
export const BROKEN = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"messages":[';

/** 答えも切りもしない。間の接続が黙って切れたときと、同じに見える */
export const SILENT = { keep: '' };

/** 本物のサーバーがメンテナンス中に返すものを、1 度だけ受け取る */
export async function realMaintenanceReply(reason) {
	const server = createHttpServer(createMaintenanceHandler({ reason }));
	await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
	try {
		return await new Promise((ok, ng) => {
			let text = '';
			const sock = connect(server.address().port, '127.0.0.1', () => sock.write('GET /api/connectors HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
			sock.setEncoding('utf8');
			sock.on('data', (d) => (text += d));
			sock.on('end', () => ok(text));
			sock.on('error', ng);
		});
	} finally {
		server.close();
	}
}

/** サーバーのふりをする。path は、絶対 URI のときも相手から見たパス */
export function asServer(path) {
	if (path.startsWith('/api/version')) return json({ env: 'test' });
	if (path.startsWith('/api/connectors')) return json({ connectors: [] });
	if (path.startsWith('/api/say')) return json({ msg_id: 'm261227-01' });
	if (path.startsWith('/api/cursor-status')) return json({ first_time: false, rooms: [] });
	if (path.startsWith('/api/admin/exit')) return json({ exit_code: 0, note: '止めます', will_restart: false, managed_by: null });
	if (path.startsWith('/api/admin/rename-preview')) {
		return json({ connectors: 1, cursors: 1, messages_from: 0, messages_to: 0, messages_body: 0, archives: 0, archive_targets: 0 });
	}
	if (path.startsWith('/api/poll')) {
		const message = {
			room_id: 'public', msg_id: 'm261227-02', msg_seq: 2, sent_at: '2026/12/27 15:00:00.000',
			msg_kind: 'say', from_connector_id: 'test-other', msg_body: '中継を通って届いた発言',
		};
		return json({ messages: [message], pending: [], rooms: [{ room_id: 'public', since: 2 }] });
	}
	return json({ messages: [] });
}

/**
 * 1 要求ごとに answer(path, 何番目か)の返すものを返す中継。
 * 文字列なら返して閉じる。{ keep: 文字列 } なら返すが閉じない。null なら答えずに切る。
 * 届いたバイト列は raws に残る。
 */
async function openRelay(answer = asServer) {
	const raws = [];
	const socks = new Set();
	const onSocket = (sock) => {
		let buf = Buffer.alloc(0);
		let done = false;
		socks.add(sock);
		sock.on('close', () => socks.delete(sock));
		sock.on('error', () => {});
		sock.on('data', (chunk) => {
			buf = Buffer.concat([buf, chunk]);
			const text = buf.toString('utf8');
			const at = text.indexOf('\r\n\r\n');
			if (done || at < 0) return;
			const need = Number(/\r\ncontent-length: (\d+)/i.exec(text)?.[1] ?? 0);
			if (buf.length < Buffer.byteLength(text.slice(0, at + 4)) + need) return;
			done = true;
			raws.push(text);
			const out = answer(text.split(' ')[1].replace(/^http:\/\/[^/]+/, ''), raws.length);
			if (out === null) sock.destroy();
			else if (typeof out === 'string') sock.end(out);
			else sock.write(out.keep);
		});
	};
	/*
	 * localhost の 2 つの番地で待つ。127.0.0.1 だけだと、Rust 版が ::1 を先に試し、
	 * 1 回の接続ごとに 2 秒ほど待たされる。IPv6 の無い PC では 1 つだけになる
	 */
	const servers = [createServer(onSocket), createServer(onSocket)];
	await new Promise((ok) => servers[0].listen(0, '127.0.0.1', ok));
	const { port } = servers[0].address();
	await new Promise((ok) => servers[1].on('error', ok).listen(port, '::1', ok));
	const close = () => {
		for (const s of socks) s.destroy();
		return Promise.all(servers.map((s) => new Promise((ok) => (s.listening ? s.close(ok) : ok()))));
	};
	return { port, raws, url: `http://${USERINFO}@127.0.0.1:${port}`, close };
}

/** 中継を立てて fn を流し、必ず片付ける */
export async function withRelay(answer, fn) {
	const relay = await openRelay(answer);
	try {
		return await fn(relay);
	} finally {
		await relay.close();
	}
}

/** 1 行目の並び。`GET http://…/api/who HTTP/1.1` の形 */
export const firstLines = (relay) => relay.raws.map((r) => r.slice(0, r.indexOf('\r\n')));

// --- CLI を起こす ---

/** この PC にプロキシの変数があっても、試験の結果が変わらないようにする */
function cleanEnv(extra = {}) {
	const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|no|all)_proxy$|^NODE_USE_ENV_PROXY$|^AICHAT_/i.test(k)));
	return { ...env, AICHAT_DATA: DATA, ...extra };
}

/**
 * CLI を 1 回起こす。中継が同じプロセスにいるので、待たずに起こす形にする。
 *
 * 出力に秘密の値が無いことは、どの試験でも必ずここで見る。試験ごとに書くと、
 * 書き忘れた試験の経路から漏れても気づけない。
 */
export function runCli(cli, args, env = {}, { secrets = SECRETS, cwd = DATA, limitMs = RUN_LIMIT_MS } = {}) {
	return new Promise((ok, ng) => {
		// 上限を付ける。経路を誤ると、CLI は最長 10 分粘り、落ちたことに気づけない
		const child = spawn(cli.cmd, [...cli.pre, ...args], { cwd, env: cleanEnv(env), windowsHide: true, timeout: limitMs });
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (d) => (stdout += d));
		child.stderr.on('data', (d) => (stderr += d));
		child.on('error', ng);
		child.on('close', (code) => {
			const out = stdout + stderr;
			const leaked = secrets.filter((s) => out.includes(s));
			// 何が漏れたかの値そのものは、試験の記録にも出さない
			if (leaked.length > 0) ng(new assert.AssertionError({ message: `出力に、出してはいけない値が ${leaked.length} 種類ある (${args.join(' ')})` }));
			else ok({ code, stdout, stderr, out });
		});
	});
}

export const ME = ':test-proxy1:';
export const WHO = ['who', '-u', TARGET];
export const SAY = ['say', ME, 'こんにちは', '-u', TARGET];
export const RENAME = ['rename', ME, 'connector', ':test-old:', ':test-new:', '--yes', '-u', TARGET];

/** 送る要求 (path で始まるもの)だけを answer にし、ほかはサーバーのふりをする */
export const onlyAt = (path, answer) => (asked) => (asked.split('?')[0] === path ? answer : asServer(asked));

/** 置き場を作り、終わったら消す。どの試験のファイルも、始めに 1 度呼ぶ */
export function useDataDir() {
	before(() => {
		rmSync(DATA, { recursive: true, force: true });
		mkdirSync(DATA, { recursive: true });
	});

	after(() => {
		rmSync(DATA, { recursive: true, force: true });
	});
}

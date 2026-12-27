/*
 * CLI が HTTP プロキシを通るときの動き (i261227-0a)。
 *
 * 【なぜ要るか】
 * VM の中には、相手へ直接は届かず、環境変数 http_proxy の示すプロキシを
 * 通さないと外へ出られないものがある。CLI は変数を見ずに直接繋いでいたので、
 * そこからは本番に繋がらなかった。
 *
 * 【何を守るか】
 *   1. 相手を外すかどうかの判断。Rust 版の試験 (src/cli-rs/src/proxy.rs)と同じ表
 *      (helpers/proxy-cases.json)で見る。2 本の CLI で答えが割れると、同じ PC で
 *      片方だけ繋がらない
 *   2. 変数が無いとき・この PC 宛てのとき、送るバイト列が今までと同じこと
 *   3. プロキシの URL・ホスト名・認証の値・応答の本文が、画面にも記録にも出ないこと。
 *      出力は AI との会話の記録に残るため、出した時点で漏れたことになる
 *   4. プロキシが返したエラーを、サーバーの応答と取り違えないこと
 *   5. 発言が二重に届かないこと
 *
 * 中継はこの試験の中に小さく立てる。相手の名前 (server.example)は引けない名前で、
 * 中継が受けて答える。手元で名前を引いていれば繋がらないので、引いていないことも分かる。
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { connect, createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { decideRoute, parseProxyUrl } from '../src/client/chat-proxy.mjs';
import { EXIT_UNREACHABLE, PROXY_WAIT_SEC } from '../src/client/options.mjs';
import { createMaintenanceHandler } from '../src/server/maintenance-handler.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CASES = JSON.parse(readFileSync(join(root, 'tests', 'helpers', 'proxy-cases.json'), 'utf8'));
const EXE = join(root, 'target', process.platform === 'win32' ? 'aichat-rs.exe' : 'aichat-rs');
const CLIENT = join(root, 'src', 'client', 'chat.mjs');
const FAST = pathToFileURL(join(root, 'tests', 'helpers', 'fast-timers.mjs')).href;
const FAST_READ = pathToFileURL(join(root, 'tests', 'helpers', 'fast-read.mjs')).href;
const DATA = join(root, 'tmp', '_data', 'unit-client-proxy');

/** 認証の値。どの出力にも出てはいけない。% の符号・元の値・Basic の値の 3 通りを見る */
const USER = 'himitsu-user';
const PASS = 'himitsu:pa/ss';
const USERINFO = 'himitsu-user:himitsu%3Apa%2Fss';
const BASIC = Buffer.from(`${USER}:${PASS}`, 'utf8').toString('base64');
const SECRETS = [USER, PASS, 'himitsu', BASIC, '127.0.0.1', 'proxy-himitsu'];

/** CLI 1 回の上限。粘る試験 (Rust 版は本当に 60 秒待つ)だけ長くする */
const RUN_LIMIT_MS = 40_000;
const SLOW_LIMIT_MS = 150_000;

/** 繋ぐ相手。引けない名前なので、中継を通らなければ必ず失敗する */
const HOST = 'server.example:8787';
const TARGET = `http://${HOST}`;

const CLIS = [
	{ name: 'node 版', isNode: true, cmd: process.execPath, pre: ['--import', FAST, CLIENT], skip: false },
	{ name: 'Rust 版', isNode: false, cmd: EXE, pre: [], skip: existsSync(EXE) ? false : 'aichat-rs が無い (先にビルドしてください)' },
];

/** 黙った相手を見切るまでの上限も縮めた CLI。Rust 版は縮める口が無いので、本当に待つ */
const withFastRead = (cli) => (cli.isNode ? { ...cli, pre: ['--import', FAST_READ, ...cli.pre] } : cli);

/** 試験を並べて流す数。CLI を起こすのは重いので、起こしすぎない */
const LANES = 5;

// --- 中継 ---

const reply = (status, type, body) =>
	`HTTP/1.1 ${status}\r\nContent-Type: ${type}\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`;
const json = (value, status = '200 OK') => reply(status, 'application/json; charset=utf-8', JSON.stringify(value));
const html = (status) => reply(status, 'text/html', `<html><body>${status} proxy-himitsu.example</body></html>`);

/** 途中で切れた応答。長さは 500 と書いてあるのに、足りない */
const BROKEN = 'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"messages":[';

/** 答えも切りもしない。間の接続が黙って切れたときと、同じに見える */
const SILENT = { keep: '' };

/** 本物のサーバーがメンテナンス中に返すものを、1 度だけ受け取る */
async function realMaintenanceReply(reason) {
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
function asServer(path) {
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
async function withRelay(answer, fn) {
	const relay = await openRelay(answer);
	try {
		return await fn(relay);
	} finally {
		await relay.close();
	}
}

/** 1 行目の並び。`GET http://…/api/who HTTP/1.1` の形 */
const firstLines = (relay) => relay.raws.map((r) => r.slice(0, r.indexOf('\r\n')));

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
function runCli(cli, args, env = {}, { secrets = SECRETS, cwd = DATA, limitMs = RUN_LIMIT_MS } = {}) {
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

const ME = ':test-proxy1:';
const WHO = ['who', '-u', TARGET];
const SAY = ['say', ME, 'こんにちは', '-u', TARGET];
const RENAME = ['rename', ME, 'connector', ':test-old:', ':test-new:', '--yes', '-u', TARGET];

/** 送る要求 (path で始まるもの)だけを answer にし、ほかはサーバーのふりをする */
const onlyAt = (path, answer) => (asked) => (asked.split('?')[0] === path ? answer : asServer(asked));

before(() => {
	rmSync(DATA, { recursive: true, force: true });
	mkdirSync(DATA, { recursive: true });
});

after(() => {
	rmSync(DATA, { recursive: true, force: true });
});

describe('相手を外すかどうかの判断 (Rust 版と同じ表)', () => {
	for (const c of CASES.route) {
		test(`${c.why}: ${c.host}:${c.port}`, () => {
			const got = decideRoute(c.host, c.port, c.env);
			assert.equal(got.refused, null, '止まる扱いになった');
			assert.equal(got.kind, c.want);
			if (c.want === 'proxy') assert.deepEqual({ host: got.proxy.host, port: got.proxy.port }, { host: 'proxy.example', port: 3128 });
			else assert.equal(got.proxy, null);
		});
	}

	test('使えない値は、変数の名前だけを返す', () => {
		const got = decideRoute('server.example', 8787, { HTTP_PROXY: 'socks5://himitsu@proxy:1080' });
		assert.deepEqual(got, { kind: 'refused', proxy: null, refused: 'HTTP_PROXY' });
	});
});

describe('プロキシの URL の読み方 (Rust 版と同じ表)', () => {
	for (const c of CASES.proxy_url) {
		test(c.why, () => {
			const got = parseProxyUrl(c.value);
			assert.deepEqual(got && { ...got }, c.want === 'refuse' ? null : c.want);
		});
	}
});

/** 粘らずに終わる試験 */
function quickGroups(cli) {
	describe(`${cli.name}: 変数が無いとき・この PC 宛てのとき`, { skip: cli.skip, concurrency: LANES }, () => {
		/*
		 * 期待値は、直す前の CLI が送ったものを測って写した (2026-12-27)。
		 * 2 本でヘッダの並びが違うのは前からのことで、そのまま守る。
		 */
		const expected = (port) => {
			const host = `Host: localhost:${port}\r\nConnection: close\r\n`;
			const body = '{"from_connector_id":"test-proxy1","room_id":"public","to_connector_id":null,"msg_body":"あ"}';
			const about = `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`;
			return [
				`GET /api/version HTTP/1.1\r\n${host}\r\n`,
				`POST /api/say HTTP/1.1\r\n${cli.isNode ? about + host : host + about}\r\n${body}`,
			];
		};

		test('変数が無ければ、送るバイト列が今までと同じ', () =>
			withRelay(asServer, async (server) => {
				const { code, out } = await runCli(cli, ['say', ME, 'あ', '-p', String(server.port)]);
				assert.equal(code, 0, out);
				assert.deepEqual(server.raws, expected(server.port));
			}));

		test('-p の接続は、http_proxy があっても直接繋ぎ、送るバイト列も変わらない', () =>
			withRelay(asServer, (server) =>
				withRelay(asServer, async (relay) => {
					const { code, out } = await runCli(cli, ['say', ME, 'あ', '-p', String(server.port)], { http_proxy: relay.url });
					assert.equal(code, 0, out);
					assert.equal(relay.raws.length, 0, 'この PC 宛てが、プロキシへ回った');
					assert.deepEqual(server.raws, expected(server.port));
				})
			));

		test('-u で 127.0.0.1 を書いても直接繋ぐ', () =>
			withRelay(asServer, (server) =>
				withRelay(asServer, async (relay) => {
					// 接続先そのものは前から画面に出る。ここでは認証の値だけを見る
					const secrets = SECRETS.filter((s) => s !== '127.0.0.1');
					const { code } = await runCli(cli, ['who', '-u', `http://127.0.0.1:${server.port}`], { http_proxy: relay.url }, { secrets });
					assert.equal(code, 0);
					assert.equal(relay.raws.length, 0);
					assert.equal(server.raws.length, 2);
				})
			));

		test('直接の待受けは、1 回の長さも開始の行も変わらない', () =>
			withRelay(asServer, async (server) => {
				const { code, out, stdout } = await runCli(
					cli, ['wait', ME, '--wait-sec', '120', '-p', String(server.port), '-a', 'dummy'], { http_proxy: 'http://proxy-himitsu.example:1' }
				);
				assert.equal(code, 0, out);
				assert.match(stdout, /^pid \d+ で待受け中 \(最大 2 分、ルーム public、test-proxy1\)$/m);
				assert.match(firstLines(server).at(-1), /&wait=120&/);
				assert.doesNotMatch(out, /プロキシ|no_proxy/);
			}));

		test('この PC 宛ての管理の操作は、変数があっても送れる', () =>
			withRelay(asServer, async (server) => {
				const args = ['shutdown', ME, '--yes', '--admin-token', 'dummy', '-p', String(server.port)];
				const { code, out } = await runCli(cli, args, { http_proxy: 'http://proxy-himitsu.example:1' });
				assert.equal(code, 0, out);
				assert.equal(firstLines(server).at(-1), 'POST /api/admin/exit HTTP/1.1');
			}));

		test('この PC に繋がらないときの案内に、プロキシの言葉を足さない', async () => {
			const args = ['shutdown', ME, '--yes', '--admin-token', 'dummy', '-p', '1'];
			const { code, out } = await runCli(cli, args, { http_proxy: 'http://proxy-himitsu.example:1' });
			assert.equal(code, EXIT_UNREACHABLE);
			assert.doesNotMatch(out, /プロキシ|no_proxy/);
		});

		test('読めない http_proxy があっても、この PC 宛てと、繋がないコマンドは動く', () =>
			withRelay(asServer, async (server) => {
				const bad = { http_proxy: 'socks5://proxy-himitsu.example:1080' };
				assert.equal((await runCli(cli, ['who', '-p', String(server.port)], bad)).code, 0);
				assert.equal((await runCli(cli, ['--help'], bad)).code, 0);
				// 待受けを止めるコマンドなので、ほかの試験と同じ ID にしない。並んで流れている待受けが止まる
				const other = ':test-proxy-unwait:';
				assert.equal((await runCli(cli, ['waiters', other, '-u', TARGET], bad)).code, 0);
				assert.equal((await runCli(cli, ['unwait', other, '-u', TARGET], bad)).code, 0);
			}));
	});

	describe(`${cli.name}: プロキシを通すとき`, { skip: cli.skip, concurrency: LANES }, () => {
		test('1 行目が絶対 URI で、Host は相手のまま、認証のヘッダが付く', () =>
			withRelay(asServer, async (relay) => {
				const { code, out } = await runCli(cli, WHO, { http_proxy: relay.url });
				assert.equal(code, 0, out);
				assert.match(out, /まだ誰も参加していません/);
				assert.equal(relay.raws.length, 2);
				for (const [i, path] of ['/api/version', '/api/connectors'].entries()) {
					const lines = relay.raws[i].split('\r\n');
					assert.equal(lines[0], `GET ${TARGET}${path} HTTP/1.1`);
					assert.deepEqual(lines.filter((l) => /^host:/i.test(l)), [`Host: ${HOST}`]);
					assert.deepEqual(lines.filter((l) => /^proxy-authorization:/i.test(l)), [`Proxy-Authorization: Basic ${BASIC}`]);
					assert.deepEqual(lines.filter((l) => /^connection:/i.test(l)), ['Connection: close']);
				}
			}));

		test('認証が無ければ、認証のヘッダを付けない', () =>
			withRelay(asServer, async (relay) => {
				const { code } = await runCli(cli, WHO, { http_proxy: `127.0.0.1:${relay.port}` });
				assert.equal(code, 0);
				assert.equal(relay.raws.length, 2);
				for (const raw of relay.raws) assert.doesNotMatch(raw, /authorization/i);
			}));

		test('本文と問い合わせの文字が、そのまま届く', () =>
			withRelay(asServer, async (relay) => {
				const said = await runCli(cli, SAY, { http_proxy: relay.url });
				assert.equal(said.code, 0, said.out);
				const [head, body] = relay.raws[1].split('\r\n\r\n');
				assert.ok(head.startsWith(`POST ${TARGET}/api/say HTTP/1.1\r\n`));
				assert.equal(JSON.parse(body).msg_body, 'こんにちは');

				relay.raws.length = 0;
				const found = await runCli(cli, ['recent', '--find', 'あ い&', '-u', TARGET], { http_proxy: relay.url });
				assert.equal(found.code, 0, found.out);
				assert.doesNotMatch(found.stdout, /プロキシ/, 'recent の標準出力に案内が混ざった');
				const target = new URL(relay.raws[1].split(' ')[1]);
				assert.equal(target.host, HOST);
				assert.equal(target.searchParams.get('find'), 'あ い&');
			}));

		test('待受けは 1 回を短くし、開始の行に「プロキシ経由」と出す', async () => {
			const cwd = join(DATA, `wait-${cli.isNode ? 'node' : 'rust'}`);
			mkdirSync(cwd, { recursive: true });
			await withRelay(asServer, async (relay) => {
				const { code, stdout, out } = await runCli(cli, ['wait', ME, '--wait-sec', '120', '-u', TARGET], { http_proxy: relay.url }, { cwd });
				assert.equal(code, 0, out);
				assert.match(stdout, /^pid \d+ で待受け中 \(最大 2 分、ルーム public、test-proxy1、プロキシ経由\)$/m);
				assert.match(stdout, /中継を通って届いた発言/);
				assert.equal(PROXY_WAIT_SEC, 50);
				assert.match(firstLines(relay).at(-1), /&wait=50&/);
			});

			// 待受けの記録にも、秘密の値を書かない (node 版は、テストのときは記録を書かない)
			const logs = join(cwd, 'logs', 'client');
			const texts = existsSync(logs) ? readdirSync(logs).map((f) => readFileSync(join(logs, f), 'utf8')) : [];
			assert.equal(texts.length, cli.isNode ? 0 : 1);
			for (const text of texts) {
				assert.match(text, /待受け開始 .*プロキシ経由/);
				assert.equal(SECRETS.filter((s) => text.includes(s)).length, 0, '記録に、出してはいけない値がある');
			}
		});

		test('短い待ちは、そのままの長さで頼む', () =>
			withRelay(asServer, async (relay) => {
				await runCli(cli, ['wait', ME, '--wait-sec', '5', '-u', TARGET, '-a', 'dummy'], { http_proxy: relay.url });
				assert.match(firstLines(relay).at(-1), /&wait=5&/);
			}));

		test('待ちの途中で切られても、繋ぎ直して発言を受け取る', () =>
			// 1: 版 / 2: 読んだ位置 / 3: 待ち (切る) / 4: 待ち直し
			withRelay((path, n) => (n === 3 ? null : asServer(path)), async (relay) => {
				const { code, stdout, stderr } = await runCli(cli, ['wait', ME, '--wait-sec', '120', '-u', TARGET, '-a', 'dummy'], { http_proxy: relay.url });
				assert.equal(code, 0, stderr);
				assert.match(stdout, /中継を通って届いた発言/);
				assert.match(stderr, /サーバーに繋がりません: http:\/\/server\.example:8787 \(プロキシ経由\)/);
				assert.equal(relay.raws.length, 4);
			}));

		test('プロキシが閉じなくても、答えが揃えば終わる', () =>
			withRelay((path) => ({ keep: asServer(path) }), async (relay) => {
				const { code, stdout } = await runCli(cli, WHO, { http_proxy: relay.url }, { limitMs: 15_000 });
				assert.equal(code, 0);
				assert.match(stdout, /まだ誰も参加していません/);
			}));

		test('待ちの前の問い合わせと、確定の応答が黙って途切れても、待受けは止まらない', { skip: cli.isNode ? false : 'client/proxy_tests.rs で見る (本当に 60 秒ずつ待つため)' }, () => {
			// 1: 版 / 2: 読んだ位置 (黙る) / 3: 読んだ位置 / 4: 待ち / 5: 確定 (黙る) / 6: 確定
			const message = { room_id: 'public', msg_id: 'm261227-01', msg_seq: 1, sent_at: '2026/12/27 15:00:00.000', msg_kind: 'say', from_connector_id: 'test-other', msg_body: '前回分' };
			const polled = json({ messages: [message], pending: [message], rooms: [{ room_id: 'public', since: 1 }] });
			return withRelay((path, n) => (n === 2 || n === 5 ? SILENT : path.startsWith('/api/poll') ? polled : asServer(path)), async (relay) => {
				const { code, stdout, stderr } = await runCli(withFastRead(cli), ['wait', ME, '--wait-sec', '120', '-u', TARGET, '-a', 'dummy'], { http_proxy: relay.url }, { limitMs: SLOW_LIMIT_MS });
				assert.equal(code, 0, stderr);
				assert.match(stdout, /前回分/);
				assert.deepEqual(firstLines(relay).map((l) => /\/api\/([a-z-]+)/.exec(l)[1]), ['version', 'cursor-status', 'cursor-status', 'poll', 'ack', 'ack']);
			});
		});

		test('途中経過の応答 (1xx)と長いヘッダが来ても、答えを読む', () => {
			const interim = 'HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\n';
			const long = (text) => text.replace('\r\n', `\r\nX-Long: ${'a'.repeat(30_000)}\r\n`);
			return withRelay((path) => interim + long(asServer(path)), async (relay) => {
				const { code, stdout, stderr } = await runCli(cli, WHO, { http_proxy: relay.url });
				assert.equal(code, 0, stderr);
				assert.match(stdout, /まだ誰も参加していません/);
			});
		});

		/*
		 * 答えは、本物の受け口 (src/server/maintenance-handler.mjs)が作ったものを使う。
		 * CLI は 503 の文が決まったものと同じかを見るので、サーバーの文だけが変わると、
		 * 入れ替えの間の待受けに「プロキシが相手に繋げません」と出るようになる。
		 */
		test('本物のサーバーのメンテナンスの 503 は、メンテナンス中と読んで待つ', async () => {
			const down = await realMaintenanceReply('入れ替え中');
			assert.match(down, /^HTTP\/1\.1 503 /);
			await withRelay((path, n) => (n === 2 ? down : asServer(path)), async (relay) => {
				const { code, stderr } = await runCli(cli, WHO, { http_proxy: relay.url });
				assert.equal(code, 0, stderr);
				assert.match(stderr, /^メンテナンス中です: 入れ替え中$/m);
				assert.doesNotMatch(stderr, /プロキシ/);
				assert.equal(relay.raws.length, 3);
			});
		});

		test('503 の後に繋がれば、発言は 1 回だけ届く', () =>
			// 503 は、プロキシが相手へ渡す前に断ったとき。届いていないので送り直す
			withRelay((path, n) => (n === 2 ? html('503 Service Unavailable') : asServer(path)), async (relay) => {
				const { code, stdout, stderr } = await runCli(cli, SAY, { http_proxy: relay.url });
				assert.equal(code, 0, stderr);
				assert.match(stdout, /送信しました \(m261227-01\)/);
				assert.match(stderr, /プロキシが相手に繋げません \(503\)/);
				assert.match(stderr, /繋ぎ直します/);
				assert.equal(relay.raws.length, 3);
			}));
	});

	describe(`${cli.name}: プロキシを通して失敗したとき`, { skip: cli.skip, concurrency: LANES }, () => {
		const via = (answer, args) =>
			withRelay(answer, async (relay) => ({ ...(await runCli(cli, args, { http_proxy: relay.url })), count: relay.raws.length }));

		for (const [what, answer] of [
			['HTML の', () => html('407 Proxy Authentication Required')],
			['error を持つ JSON の', () => json({ error: 'proxy-himitsu.example' }, '407 Proxy Authentication Required')],
		]) {
			test(`${what} 407 は、認証を求めていると言って止まる`, async () => {
				const { code, stderr, count } = await via(answer, WHO);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが認証を求めています \(407\)。張り直しても直りません/);
				assert.equal(count, 2, '粘っている');
			});
		}

		for (const [what, args, path, check] of [
			['発言', SAY, '/api/say', 'recent'],
			['名前の変更', RENAME, '/api/admin/rename', 'recent・who・archives'],
		]) {
			test(`${what}を断られたら (403)、届いたかの確かめ方も添える`, async () => {
				const { code, stderr } = await via(onlyAt(path, html('403 Forbidden')), args);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが応答しました \(403\)/);
				assert.match(stderr, new RegExp(`^  届いたか分かりません。送り直す前に、${check} で確かめてください$`, 'm'));
			});

			test(`${what}で 502 が返ったら、送り直さず、確かめる先を出す`, async () => {
				// 502 は、相手へ渡した後に切れたときにも返る。届いているかもしれない
				const { code, stderr, count } = await via(onlyAt(path, html('502 Bad Gateway')), args);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが、サーバーの応答を受け取れませんでした \(502\)。届いたか分かりません/);
				assert.match(stderr, new RegExp(`^  送り直す前に、${check} で確かめてください$`, 'm'));
				assert.equal(count, args === SAY ? 2 : 3, '送り直した');
			});
		}

		test('読むだけのコマンドと、発言の 407 には、届いたかの話を出さない', async () => {
			const read = await via(() => html('403 Forbidden'), WHO);
			const said = await via(onlyAt('/api/say', html('407 Proxy Authentication Required')), SAY);
			for (const { code, stderr } of [read, said]) {
				assert.equal(code, 1);
				assert.doesNotMatch(stderr, /届いたか/);
			}
		});

		for (const status of ['403 Forbidden', '302 Found', '200 OK']) {
			test(`${status} の HTML は、番号を添えて止まる`, async () => {
				const { code, stdout, stderr } = await via(() => html(status), WHO);
				assert.equal(code, 1);
				assert.match(stderr, new RegExp(`プロキシが応答しました \\(${status.slice(0, 3)}\\)`));
				// サーバーの答えではないので、環境の印も出さない
				assert.equal(stdout, '');
				assert.doesNotMatch(stderr, /本番|テスト|諦めました/);
			});
		}

		for (const [what, answer] of [
			['504 が返ったら', () => html('504 Gateway Timeout')],
			['応答の途中で切れたら', () => BROKEN],
			['答えずに切れたら', () => null],
		]) {
			test(`発言して${what}、送り直さず、確かめ方を案内する`, async () => {
				const { code, stdout, stderr, count } = await via((path) => (path.startsWith('/api/say') ? answer() : asServer(path)), SAY);
				assert.equal(code, 1);
				assert.match(stderr, /届いたか分かりません/);
				assert.match(stderr, /recent で確かめてください/);
				assert.doesNotMatch(stdout, /送信しました/);
				assert.equal(count, 2, '送り直した');
			});
		}

		test('サーバーの断り (400 の JSON)は、プロキシを通しても今までと同じ', async () => {
			const { code, stderr } = await via((path) => (path.startsWith('/api/say') ? json({ error: '求め方が違います' }, '400 Bad Request') : asServer(path)), SAY);
			assert.equal(code, 1);
			assert.match(stderr, /エラー \(400\): 求め方が違います/);
		});

		for (const command of [['restart', ME, '--yes'], ['shutdown', ME, '--yes'], ['admin', 'token', 'list']]) {
			test(`${command[0]} は、何も送らずに止まる`, async () => {
				const { code, stderr, count } = await via(asServer, [...command, '--admin-token', 'dummy', '-u', TARGET]);
				assert.equal(code, 1);
				assert.match(stderr, new RegExp(`^${command[0]} は、プロキシを通して送れません`));
				assert.equal(count, 0, '送っている');
			});
		}

		for (const [what, value] of [
			['https://', `https://${USERINFO}@proxy-himitsu.example:3128`],
			['socks5://', `socks5://${USERINFO}@proxy-himitsu.example:1080`],
			['ポートが読めない', `http://${USERINFO}@proxy-himitsu.example:abc`],
			['% が壊れた', 'http://himitsu-user:50%off@proxy-himitsu:3128'],
		]) {
			test(`${what} 値は、繋がずに止まり、使える形を案内する`, async () => {
				const { code, stdout, stderr } = await runCli(cli, WHO, { http_proxy: value });
				assert.equal(code, 2);
				assert.match(stderr, /環境変数 http_proxy の値は、プロキシとして使えません/i);
				assert.match(stderr, /http:\/\/ホスト:ポート/);
				assert.equal(stdout, '');
				assert.doesNotMatch(stderr, /繋がりません|諦めました/);
			});
		}
	});

}

/**
 * 諦めるまで粘る試験。Rust 版は本当に 60 秒待つので、3 本に絞る。
 * 503・504・途中で切れたときの Rust 版は、client.rs の中の試験が待たずに見る。
 */
function giveUpGroup(cli) {
	describe(`${cli.name}: 諦めるまで粘るとき`, { skip: cli.skip, concurrency: 8 }, () => {
		const giveUp = async (answer, env = {}) =>
			withRelay(answer, async (relay) => {
				const got = await runCli(cli, WHO, { http_proxy: relay.url, ...env }, { limitMs: SLOW_LIMIT_MS });
				assert.equal(got.code, EXIT_UNREACHABLE, got.out);
				return { ...got, count: relay.raws.length };
			});

		for (const status of cli.isNode ? ['502 Bad Gateway', '503 Service Unavailable', '504 Gateway Timeout'] : ['502 Bad Gateway']) {
			test(`${status} は「プロキシが相手に繋げません」で、メンテナンス中と言わない`, async () => {
				const { stderr, count } = await giveUp(() => html(status));
				assert.match(stderr, new RegExp(`諦めました: プロキシが相手に繋げません \\(${status.slice(0, 3)}\\)`));
				assert.doesNotMatch(stderr, /メンテナンス/);
				assert.equal(count, 8, '版を聞く 1 回 + 始めの 1 回 + 繋ぎ直し 6 回');
			});
		}

		// 上限は 60 秒。Rust 版は本当に待つ。node 版は fast-read が 10 秒に縮める
		test('発言の答えが黙って途切れたら、上限で見切り、送り直さない', () =>
			withRelay(onlyAt('/api/say', SILENT), async (relay) => {
				const { code, stderr } = await runCli(withFastRead(cli), SAY, { http_proxy: relay.url }, { limitMs: SLOW_LIMIT_MS });
				assert.equal(code, 1, stderr);
				assert.match(stderr, /プロキシから、応答を受け取れませんでした。届いたか分かりません/);
				assert.match(stderr, /^  送り直す前に、recent で確かめてください$/m);
				assert.equal(relay.raws.length, 2, '送り直した');
			}));

		test('プロキシの名前が引けなくても、その名前を出さない', async () => {
			const { stderr } = await giveUp(asServer, { http_proxy: `http://${USERINFO}@proxy-himitsu.invalid:3128` });
			assert.match(stderr, /サーバーに繋がりません: http:\/\/server\.example:8787 \(プロキシ経由\)/);
			assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
		});

		test('no_proxy に当たる相手は直接繋ぎ、そのことを案内に添える', async () => {
			const { stderr, count } = await giveUp(asServer, { no_proxy: 'other.test,.example' });
			assert.equal(count, 0, 'プロキシを通っている');
			assert.match(stderr, /サーバーに繋がりません: http:\/\/server\.example:8787 \(no_proxy に当たるので直接\)/);
			assert.match(stderr, /諦めました: 繋がりません \(.+、no_proxy に当たるので直接\)/);
		});

		if (cli.isNode) {
			test('変数が無ければ、案内に何も足さない', async () => {
				const { stderr } = await giveUp(asServer, { http_proxy: '' });
				assert.match(stderr, /^サーバーに繋がりません: http:\/\/server\.example:8787$/m);
				assert.match(stderr, /^諦めました: 繋がりません \(ENOTFOUND\)$/m);
			});

			test('答えずに切られ続けたら、繋がらない扱いで諦める', async () => {
				const { stderr } = await giveUp(() => null);
				assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
			});

			test('応答の途中で切られ続けたら、繋がらない扱いで諦める', async () => {
				const { stderr } = await giveUp(() => BROKEN);
				assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
			});

			for (const body of [{ message: 'proxy-himitsu.example' }, { error: 'upstream', detail: 'proxy-himitsu.example' }]) {
				test(`サーバーの文でない JSON の 503 は、プロキシの応答と見なす (${Object.keys(body)})`, async () => {
					const { stderr } = await giveUp(() => json(body, '503 Service Unavailable'));
					assert.match(stderr, /諦めました: プロキシが相手に繋げません \(503\)/);
					assert.doesNotMatch(stderr, /メンテナンス|upstream/);
				});
			}

			test('サーバーのメンテナンスの 503 は、プロキシを通しても今までと同じ', async () => {
				const { stderr } = await giveUp(() => json({ error: 'メンテナンス中です', detail: 'DB を作り直しています', retry_after_sec: 60 }, '503 Service Unavailable'));
				assert.match(stderr, /諦めました: メンテナンス中です \(DB を作り直しています\)/);
				assert.doesNotMatch(stderr, /プロキシが/);
			});
		}
	});
}

/*
 * Rust 版の粘る試験は、ほとんどの時間を待っているだけなので、ほかと並べて流す。
 * 順に流すと、PC が混んだときに一括実行の上限 (1 本 300 秒)に近づく。
 */
// 並べる数は、中の節にも受け継がれる。節どうしも 2 つずつ並んで流れる
describe('CLI を起こす', { concurrency: 2 }, () => {
	giveUpGroup(CLIS[1]);
	describe('粘る Rust 版のほか', () => {
		for (const cli of CLIS) quickGroups(cli);
		giveUpGroup(CLIS[0]);
	});
});

test('2 本の CLI で、プロキシのときの文と終了コードが同じ', { skip: CLIS[1].skip }, async () => {
	const same = async (args, env) => {
		const [a, b] = await Promise.all(CLIS.map((cli) => runCli(cli, args, env)));
		assert.equal(b.out, a.out);
		assert.equal(b.code, a.code);
		assert.notEqual(a.code, 0);
	};
	for (const [args, answer] of [
		[WHO, () => html('407 Proxy Authentication Required')],
		[WHO, () => html('403 Forbidden')],
		[SAY, onlyAt('/api/say', html('502 Bad Gateway'))],
		[SAY, onlyAt('/api/say', html('403 Forbidden'))],
		[SAY, onlyAt('/api/say', BROKEN)],
		[RENAME, onlyAt('/api/admin/rename', html('403 Forbidden'))],
		[['restart', ME, '--yes', '--admin-token', 'dummy', '-u', TARGET], asServer],
	]) {
		await withRelay(answer, (relay) => same(args, { http_proxy: relay.url }));
	}
	await same(WHO, { http_proxy: 'https://proxy-himitsu.example:1' });
});

test('node 版の https:// の相手は、変数があっても今までどおり直接繋ぐ', () =>
	// https:// を受けるのは node 版だけ。http_proxy は http:// の相手のための変数
	withRelay(asServer, async (relay) => {
		const { code, out } = await runCli(CLIS[0], ['who', '-u', 'https://server.invalid:8787'], { http_proxy: relay.url });
		assert.equal(code, EXIT_UNREACHABLE);
		assert.equal(relay.raws.length, 0);
		assert.doesNotMatch(out, /プロキシ|no_proxy/);
	}));

/*
 * 共通の決めごとで、プロキシのある PC には NODE_USE_ENV_PROXY=1 を入れる。node の
 * fetch はこれで中継を通る。CLI は node:http に自分で書くので、二重に通ったり、
 * この PC 宛てまで回ったりしないことを見る。bun の fetch は、設定が無くても通る。
 */
async function assertOnce(cli, env) {
	await withRelay(asServer, (server) =>
		withRelay(asServer, async (relay) => {
			const { code, out } = await runCli(cli, SAY, { ...env, http_proxy: relay.url });
			assert.equal(code, 0, out);
			assert.deepEqual(firstLines(relay), [`GET ${TARGET}/api/version HTTP/1.1`, `POST ${TARGET}/api/say HTTP/1.1`]);
			for (const raw of relay.raws) assert.equal(raw.match(/^proxy-authorization:/gim)?.length, 1);

			relay.raws.length = 0;
			for (const place of [['-p', String(server.port)], ['-u', `http://127.0.0.1:${server.port}`]]) {
				server.raws.length = 0;
				const secrets = SECRETS.filter((s) => s !== '127.0.0.1');
				const direct = await runCli(cli, ['who', ...place], { ...env, http_proxy: relay.url }, { secrets });
				assert.equal(direct.code, 0, direct.out);
				assert.equal(relay.raws.length, 0, 'この PC 宛てが、プロキシへ回った');
				assert.deepEqual(firstLines(server), ['GET /api/version HTTP/1.1', 'GET /api/connectors HTTP/1.1']);
			}
		})
	);
}

test('NODE_USE_ENV_PROXY=1 の node でも、中継は 1 回だけ通り、この PC 宛ては通らない', () => assertOnce(CLIS[0], { NODE_USE_ENV_PROXY: '1' }));

const hasBun = spawnSync('bun', ['--version'], { windowsHide: true }).status === 0;

for (const flag of ['', '1']) {
	test(`bun でも、中継は 1 回だけ通り、この PC 宛ては通らない (NODE_USE_ENV_PROXY=${flag || 'なし'})`, { skip: hasBun ? false : 'bun が無い' }, () =>
		assertOnce({ cmd: 'bun', pre: ['run', CLIENT] }, flag ? { NODE_USE_ENV_PROXY: flag } : {}));
}

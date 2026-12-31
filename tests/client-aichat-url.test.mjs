/*
 * 接続先を環境変数 AICHAT_URL からも読む (i261230-02、決定 100-A・101-A・102-A)。
 *
 * 【決めごと】
 *   引数 (-p・-u) があれば引数だけを見る。無いときだけ AICHAT_URL を使う (100-A)。
 *   -a だけがあって接続先の引数が無ければ、AICHAT_URL を使わずに止める (101-A)。
 *   restart・shutdown・admin は、接続先の引数を必須にする (102-A)。
 *
 * 【なぜ「届いた数」を見るか】
 * 終了コード 2 だけを見ると、送ってから止まっても通る。偽のサーバを立てて
 * AICHAT_URL に入れ、1 件も届かないことまで見る。守りたいのは、試験のつもりの
 * 発言や停止の命令が本番に届かないことである。
 *
 * node 版と Rust 版の両方で同じ試験を流す。Rust 版の exe が無ければ、その分は飛ばす。
 */
import './helpers/no-proxy-env.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { readEnvUrl, portOfUrl } from '../src/client/chat-place.mjs';
import { targetOf, planUnwait, splitMissing } from '../src/client/waiters-pick.mjs';
import { findEnvUrl, envUrlOf } from '../src/client/proc-list.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CLIENT = join(root, 'src', 'client', 'chat.mjs');
const EXE = join(root, 'target', process.platform === 'win32' ? 'aichat-rs.exe' : 'aichat-rs');
const CASES = JSON.parse(readFileSync(join(root, 'tests', 'helpers', 'aichat-url-cases.json'), 'utf8'));

const ENV = { ...process.env, AICHAT_DATA: join(root, 'tmp', '_data', 'unit-aichat-url') };

const VERSIONS = [
	{ name: 'node 版', file: process.execPath, head: [CLIENT], ready: true },
	{ name: 'Rust 版', file: EXE, head: [], ready: existsSync(EXE) },
];

/** 流して、失敗しても終了コードと出力を返す */
function run(version, args, env = {}) {
	return new Promise((done) => {
		execFile(version.file, [...version.head, ...args], { env: { ...ENV, ...env }, encoding: 'utf8' }, (err, stdout, stderr) => {
			done({ code: err ? err.code : 0, stdout, stderr, all: `${stdout}${stderr}` });
		});
	});
}

describe('AICHAT_URL の値の読み方 (readEnvUrl)', () => {
	for (const c of CASES.value) {
		test(`${c.why}: ${JSON.stringify(c.value)} → ${c.want}`, () => {
			const got = readEnvUrl(c.value);
			if (c.want === 'none') return assert.equal(got.kind, 'none');
			if (c.want === 'refuse') return assert.equal(got.kind, 'bad');
			assert.deepEqual({ kind: got.kind, host: got.host, port: got.port }, { kind: 'ok', host: c.host, port: c.want });
		});
	}

	test('変数が無ければ none', () => assert.equal(readEnvUrl(undefined).kind, 'none'));

	for (const c of CASES.place) {
		test(`--url の ${c.url} のポートは ${c.want}`, () => assert.equal(portOfUrl(c.url), c.want));
	}
});

describe('待受けの接続先の読み分け', () => {
	const CMD = 'aichat.exe wait :me: -r public';

	test('引数があれば、環境変数の値は見ない', () => {
		const t = targetOf('aichat.exe wait :me: -p 9000', 'public', 'http://server.example:8787');
		assert.equal(t.port, 9000);
		assert.equal(t.target, ':9000');
	});

	test('引数が無ければ、環境変数の値を使い、ホスト名は出さない', () => {
		const t = targetOf(CMD, 'public', 'http://server.example:8787');
		assert.deepEqual([t.port, t.target, t.unknown], [8787, ':8787 (AICHAT_URL)', false]);
	});

	test('引数も変数も無いのに走っていれば不明。何とも一致しない (指摘 208)', () => {
		// 接続先が無ければすぐ止まるので、走り続けることは無い。読み方の側がずれている
		const t = targetOf(CMD, 'public', null);
		assert.deepEqual([t.port, t.target, t.unknown], [null, '(未指定)', true]);
	});

	test('環境変数を読めなければ不明。何とも一致しない', () => {
		const t = targetOf(CMD, 'public', undefined);
		assert.deepEqual([t.port, t.unknown], [null, true]);
	});

	test('値の形が使えないときも不明', () => {
		assert.equal(targetOf(CMD, 'public', 'https://server.example').unknown, true);
	});

	test('不明の待受けは unwait で止めず、理由を添える', () => {
		const h = { pid: 1, id: 'me', ...targetOf(CMD, 'public', undefined) };
		const plan = planUnwait([h], 'me', { port: 8787, rooms: ['public'] });
		assert.deepEqual(plan.targets, []);
		assert.match(plan.strays[0].reason, /接続先が読めない/);
	});

	test('足りないルームを不明の待受けが覆っていれば、張れとは言わない側に分ける', () => {
		const mine = [{ rooms: ['a'] }];
		const unknown = [{ rooms: ['b'] }];
		assert.deepEqual(splitMissing(mine, unknown, ['a', 'b', 'c']), { missing: ['c'], unsure: ['b'] });
	});
});

describe('環境の並びから AICHAT_URL を探す (findEnvUrl)', () => {
	const block = (items, tail = '\0') => Buffer.from(items.map((s) => `${s}\0`).join('') + tail, 'utf16le');

	test('値を取り出す。名前の大文字と小文字は区別しない (Windows の決まり)', () => {
		assert.equal(findEnvUrl(block(['=C:=C:\\work', 'A=1', 'Aichat_Url=http://x:1', 'B=2'])), 'http://x:1');
	});

	test('名前の途中が同じだけの変数には当たらない', () => {
		assert.equal(findEnvUrl(block(['AICHAT_URL_OLD=http://x:1', 'MY_AICHAT_URL=http://x:2'])), null);
	});

	test('終わりの印が無い・= が無い・長さが奇数なら、読めなかったものとする', () => {
		// 位置がずれて別の所を読んだとき。「変数が無い」と言い切ると、張れと案内してしまう
		assert.equal(findEnvUrl(block(['A=1'], '')), undefined);
		assert.equal(findEnvUrl(block(['ごみ'])), undefined);
		assert.equal(findEnvUrl(Buffer.from([65, 0, 61])), undefined);
		assert.equal(findEnvUrl(Buffer.alloc(0)), undefined);
	});
});

/** 待受けに見える仮のプロセスを立てる。url が null なら AICHAT_URL を渡さない */
function dummy(id, url, extra = []) {
	const env = { ...ENV };
	if (url !== null) env.AICHAT_URL = url;
	return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'wait', `:${id}:`, ...extra, '-r', 'public'], { stdio: 'ignore', windowsHide: true, env });
}
const settle = () => new Promise((done) => setTimeout(done, 1500));
const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
};

describe('ほかのプロセスの AICHAT_URL を読む (envUrlOf)', { skip: process.platform === 'darwin' ? 'Mac では読めない' : false }, () => {
	test('渡した値が読め、渡していないプロセスでは null になる', async () => {
		const a = dummy('test-env-a', 'http://server.example:12345');
		const b = dummy('test-env-b', null);
		try {
			await settle();
			assert.equal(await envUrlOf(a.pid), 'http://server.example:12345');
			assert.equal(await envUrlOf(b.pid), null);
		} finally {
			a.kill();
			b.kill();
		}
	});

	const bun = spawnSync('bun', ['--version'], { encoding: 'utf8', shell: process.platform === 'win32' });
	test('bun でも同じ値が読める', { skip: bun.status === 0 ? false : 'bun が無い' }, async () => {
		const a = dummy('test-env-c', 'http://server.example:12346');
		try {
			await settle();
			const got = await run({ file: 'bun', head: [] }, [CLIENT, 'waiters', ':test-env-c:', '-p', '12346', '-r', 'public']);
			assert.match(got.stdout, /自分 \(test-env-c\): 1 本/, got.all);
		} finally {
			a.kill();
		}
	});
});

for (const v of VERSIONS) {
	describe(`${v.name}: AICHAT_URL の使い方`, { skip: v.ready ? false : 'aichat-rs が無い (先にビルドしてください)' }, () => {
		/** @type {import('node:http').Server} */
		let server;
		let hits = [];
		let url = '';
		let port = 0;

		before(async () => {
			server = createServer((req, res) => {
				hits.push(req.url);
				res.setHeader('Content-Type', 'application/json');
				res.end(JSON.stringify(req.url === '/api/version' ? { env: 'prod' } : { connectors: [], messages: [], rooms: [] }));
			});
			await new Promise((done) => server.listen(0, '127.0.0.1', () => done(null)));
			port = /** @type {import('node:net').AddressInfo} */ (server.address()).port;
			url = `http://127.0.0.1:${port}`;
		});
		after(() => server.close());

		/** 流して、偽のサーバに届いた分も返す */
		const go = async (args, env = { AICHAT_URL: url }) => {
			hits = [];
			const r = await run(v, args, env);
			return { ...r, hits: [...hits] };
		};

		test('引数が無ければ AICHAT_URL へ繋ぎ、変数から取ったと出し、ホスト名は出さない', async () => {
			const r = await go(['who']);
			assert.equal(r.code, 0, r.all);
			assert.ok(r.hits.length >= 2, '届いていない');
			assert.match(r.stderr, new RegExp(`本番 \\(:${port} \\(AICHAT_URL\\)\\)`));
			assert.doesNotMatch(r.all, /127\.0\.0\.1/);
		});

		test('引数があれば引数が勝つ', async () => {
			// 1 番ポートは誰も待っていない。shutdown は粘らないので、すぐ終わる
			const r = await go(['shutdown', ':test-url:', '-p', '1', '--yes', '--admin-token', 'dummy']);
			assert.equal(r.code, 3, r.all);
			assert.deepEqual(r.hits, []);
		});

		test('壊れた AICHAT_URL があっても、引数で渡せば使える', async () => {
			const r = await go(['who', '-u', url], { AICHAT_URL: 'https://secret.example' });
			assert.equal(r.code, 0, r.all);
			assert.ok(r.hits.length >= 1);
		});

		for (const value of ['', '   ']) {
			test(`空の値 (${JSON.stringify(value)}) は無いのと同じで、終了コード 2`, async () => {
				const r = await go(['who'], { AICHAT_URL: value });
				assert.equal(r.code, 2);
				assert.match(r.stderr, /接続先が指定されていません/);
				assert.match(r.stderr, /AICHAT_URL/, '変数で渡せることを案内していない');
			});
		}

		for (const args of [['who'], ['waiters', ':test-url:'], ['unwait', ':test-url:']]) {
			test(`使えない値なら ${args[0]} は終了コード 2。値は出さない`, async () => {
				const r = await go(args, { AICHAT_URL: 'https://secret.example' });
				assert.equal(r.code, 2);
				assert.match(r.stderr, /環境変数 AICHAT_URL の値は、接続先として使えません/);
				assert.doesNotMatch(r.all, /secret\.example/);
			});
		}

		test('使えない値でも --help は出る。値は出さない', async () => {
			const r = await go(['--help'], { AICHAT_URL: 'https://secret.example' });
			assert.equal(r.code, 0);
			assert.match(r.stdout, /接続先: \(AICHAT_URL の値が使えません\)/);
			assert.doesNotMatch(r.all, /secret\.example/);
		});

		test('--help の接続先に、変数から取ったことを出す', async () => {
			const r = await go(['--help']);
			assert.match(r.stdout, new RegExp(`接続先: :${port} \\(AICHAT_URL\\)`));
		});

		// 101-A: トークンと接続先は、同じ渡し方で揃える
		for (const args of [
			['say', ':test-url:', '本文', '-a', 'dummy'],
			['who', '--access-token', 'dummy'],
			['waiters', ':test-url:', '-a', 'dummy'],
			['unwait', ':test-url:', '-a', 'dummy'],
		]) {
			test(`${args.join(' ')} は、AICHAT_URL を使わずに終了コード 2`, async () => {
				const r = await go(args);
				assert.equal(r.code, 2, r.all);
				assert.match(r.stderr, /--access-token を渡すときは/);
				assert.deepEqual(r.hits, [], '本番に届いている');
			});
		}

		// 102-A: 全プロジェクトに影響する操作は、どのサーバかを毎回書く
		for (const args of [
			['restart', ':test-url:', '--yes'],
			['shutdown', ':test-url:', '--yes'],
			['admin', 'token', 'list'],
		]) {
			test(`${args[0]} は、AICHAT_URL を使わずに終了コード 2`, async () => {
				const r = await go([...args, '--admin-token', 'dummy']);
				assert.equal(r.code, 2, r.all);
				assert.match(r.stderr, new RegExp(`接続先が指定されていません。${args[0]} には`));
				assert.deepEqual(r.hits, [], '本番に届いている');
			});
		}

		// 接続先を書いたつもりの誤り。AICHAT_URL へ流さない (指摘 192)
		for (const args of [
			['say', ':test-url:', '本文', '-p'],
			['say', ':test-url:', '本文', '--url'],
			['say', ':test-url:', '本文', '-u', ''],
			['say', ':test-url:', '本文', '-p', ''],
			['say', ':test-url:', '本文', '--port=1234'],
			['say', ':test-url:', '本文', '--url=http://x:1'],
			['say', ':test-url:', '本文', '-p=1234'],
			// 渡した変数が空で、値が引数ごと消えた形 (指摘 206)
			['say', ':test-url:', '本文', '-r', '-p'],
			['say', ':test-url:', '本文', '-r', '--port=1234'],
			['say', ':test-url:', '本文', '--to', '--url'],
			['say', ':test-url:', '本文', '-r', '-a'],
			['archive', ':test-url:', 'room', 'x', '--yes', '--description', '-p'], // 指摘 217
			['say', ':test-url:', '本文', '-r', '-a', 'dummy'],
			['say', ':test-url:', '本文', '-a=dummy'],
			['say', ':test-url:', '本文', '--access-token=dummy'],
		]) {
			test(`${args.slice(3).map((a) => JSON.stringify(a)).join(' ')} は終了コード 2 で、届かない`, async () => {
				const r = await go(args);
				assert.equal(r.code, 2, r.all);
				assert.deepEqual(r.hits, [], '本番に届いている');
			});
		}

		test('ほかのオプションの値に入った --port= は、接続先の誤りと読まない', async () => {
			for (const word of ['--port=1234', '-p', '-a']) {
				const r = await go(['recent', '--find', word]);
				assert.equal(r.code, 0, r.all);
			}
		});

		test('サーバーが断った文に AICHAT_URL のホスト名があっても、画面に出さない (指摘 207)', async () => {
			// 本物のサーバーは、許していない Host を 403 の文に入れて返す
			const refuse = createServer((req, res) => {
				res.statusCode = 403;
				res.setHeader('Content-Type', 'application/json');
				res.end(JSON.stringify({ error: `この Host では受け付けません: LocalHost:${refusePort} (足せます)`, detail: 'localhost。' }));
			});
			await new Promise((done) => refuse.listen(0, 'localhost', () => done(null)));
			const refusePort = /** @type {import('node:net').AddressInfo} */ (refuse.address()).port;
			try {
				const r = await go(['who'], { AICHAT_URL: `http://localhost:${refusePort}` });
				assert.equal(r.code, 1, r.all);
				assert.match(r.stderr, new RegExp(`受け付けません: \\(AICHAT_URL のホスト\\):${refusePort} \\(足せます\\)`));
				assert.doesNotMatch(r.all, /localhost/i);

				// 引数で渡したときは、書いた本人が知っている値なので、そのまま出す
				const p = await go(['who', '-u', `http://localhost:${refusePort}`]);
				assert.match(p.stderr, /受け付けません: LocalHost:/);
			} finally {
				refuse.close();
			}
		});

		for (const args of [['restart', ':test-url:', '--yes'], ['admin', 'token', 'list'], ['who', '-a', 'dummy']]) {
			test(`${args.join(' ')} は、変数が無いときも、AICHAT_URL を設定すればよいとは言わない (指摘 209)`, async () => {
				const r = await go(args, {});
				assert.equal(r.code, 2, r.all);
				assert.match(r.stderr, /環境変数 AICHAT_URL は使いません/);
				assert.doesNotMatch(r.stderr, /設定しておけば/);
			});
		}

		test('待受けが無いときの見本に、接続先を書かない', async () => {
			const r = await go(['waiters', `:test-url-none-${process.pid}:`, '-r', 'public']);
			assert.equal(r.code, 0, r.all);
			assert.match(r.stdout, new RegExp(`aichat wait :test-url-none-${process.pid}: -r public`));
			assert.doesNotMatch(r.stdout, /null|undefined| -u /);
		});

		test('環境変数だけの待受けを waiters が数え、unwait が止める。別の値の分は止めない', async () => {
			const id = `test-url-${v.head.length}-${process.pid}`;
			const mine = dummy(id, url);
			const other = dummy(id, 'http://127.0.0.1:9');
			try {
				await settle();
				const w = await go(['waiters', `:${id}:`, '-r', 'public']);
				assert.match(w.stdout, new RegExp(`:${port} \\(AICHAT_URL\\) を見ている待受け`));
				assert.match(w.stdout, new RegExp(`自分 \\(${id}\\): 1 本`), w.all);
				assert.match(w.stdout, new RegExp(`別の場所に 1 本: pid ${other.pid} `));

				// -p で数えても同じ 1 本が見える (移行の途中は、両方の渡し方が混ざる)
				const p = await go(['waiters', `:${id}:`, '-p', String(port), '-r', 'public']);
				assert.match(p.stdout, new RegExp(`自分 \\(${id}\\): 1 本`), p.all);

				const u = await go(['unwait', `:${id}:`, '-r', 'public']);
				assert.equal(u.code, 1, u.all);
				assert.match(u.stdout, /止めた 1 本 .* 止めていない 1 本/);
				assert.equal(alive(mine.pid), false, '止めていない');
				assert.equal(alive(other.pid), true, '別の場所の待受けを止めている');
			} finally {
				mine.kill();
				other.kill();
			}
		});

		test('接続先が読めない待受けがあれば、張れとは言わず、unwait でも止めない', async () => {
			const id = `test-url-x${v.head.length}-${process.pid}`;
			const child = dummy(id, 'https://secret.example');
			try {
				await settle();
				const w = await go(['waiters', `:${id}:`, '-r', 'public']);
				assert.match(w.stdout, new RegExp(`pid ${child.pid}`), w.all);
				assert.match(w.stdout, /接続先が読めないので、判断できません/);
				assert.doesNotMatch(w.stdout, /次を張ってください|すべて覆えています/);
				assert.doesNotMatch(w.all, /secret\.example/);

				const u = await go(['unwait', `:${id}:`, '-r', 'public']);
				assert.equal(u.code, 1);
				assert.match(u.stdout, /止めていない: 接続先が読めない/);
				assert.equal(alive(child.pid), true, '読めない待受けを止めている');
			} finally {
				child.kill();
			}
		});
	});
}

describe('node 版と Rust 版の出力が同じ', { skip: VERSIONS[1].ready ? false : 'aichat-rs が無い (先にビルドしてください)' }, () => {
	const cases = [
		[['--help'], { AICHAT_URL: 'http://server.example:8787' }],
		[['--help'], { AICHAT_URL: 'https://server.example' }],
		[['who'], {}],
		[['who'], { AICHAT_URL: 'https://server.example' }],
		[['who', '-a', 'x'], { AICHAT_URL: 'http://server.example:8787' }],
		[['who', '-p'], {}],
		[['who', '-u', ''], {}],
		[['who', '--port=1'], {}],
		[['who', '-a=x'], {}],
		[['who', '-r', '-p'], { AICHAT_URL: 'http://server.example:8787' }],
		[['who', '-r', '-a', 'x'], { AICHAT_URL: 'http://server.example:8787' }],
		[['who', '-a', 'x'], {}],
		[['restart', ':me:'], {}],
		[['say'], { AICHAT_URL: 'https://server.example' }],
		[['restart', ':me:'], { AICHAT_URL: 'http://server.example:8787' }],
		[['admin', 'token', 'list'], { AICHAT_URL: 'http://server.example:8787' }],
		[['waiters', ':me:'], {}],
		[['waiters', ':me:'], { AICHAT_URL: 'https://server.example' }],
		[['waiters', ':me:', '-a', 'x'], { AICHAT_URL: 'http://server.example:8787' }],
		[['waiters', `:test-same-${process.pid}:`], { AICHAT_URL: 'http://server.example:49151' }],
		[['unwait', `:test-same-${process.pid}:`], { AICHAT_URL: 'http://server.example' }],
	];
	for (const [args, env] of cases) {
		test(`${args.join(' ')} ${JSON.stringify(env)}`, async () => {
			const [node, rust] = [await run(VERSIONS[0], args, env), await run(VERSIONS[1], args, env)];
			assert.equal(rust.all, node.all, '出力が違う');
			assert.equal(rust.code, node.code, '終了コードが違う');
		});
	}
});

describe('試験と道具が、本番の AICHAT_URL を拾わない', () => {
	test('CLI を起こす試験は、変数を外す部品を必ず読み込む', () => {
		const dir = join(root, 'tests');
		const missing = readdirSync(dir)
			.filter((f) => f.endsWith('.test.mjs'))
			.filter((f) => {
				const src = readFileSync(join(dir, f), 'utf8');
				// 部品や ps1 を通して起こすものも含める (指摘 214)
				return /chat\.mjs|aichat-rs|aichat\.exe|aichat-bun|aichat-node|restore\.ps1|proxy-relay/.test(src) && !/import '\.\/helpers\/no-proxy-env\.mjs'/.test(src);
			});
		assert.deepEqual(missing, [], `no-proxy-env.mjs を読んでいない: ${missing.join(' ')}`);
	});

	test('部品を読むと、AICHAT_URL が消える', () => {
		const r = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./tests/helpers/no-proxy-env.mjs'); console.log(process.env.AICHAT_URL ?? 'なし')"], {
			cwd: root,
			encoding: 'utf8',
			env: { ...ENV, AICHAT_URL: 'http://server.example:8787' },
		});
		assert.equal(r.stdout.trim(), 'なし', r.stderr);
	});

	test('compare-cli.mjs は、試験用サーバが無ければ何も流さずに止まる (指摘 194)', { skip: existsSync(EXE) ? false : 'aichat-rs が無い' }, async () => {
		const hits = [];
		const server = createServer((req, res) => {
			hits.push(req.url);
			res.end('{}');
		});
		await new Promise((done) => server.listen(0, '127.0.0.1', () => done(null)));
		const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
		try {
			const tool = { file: process.execPath, head: [join(root, 'tools', '40_test', 'compare-cli.mjs')] };
			const r = await run(tool, ['who'], { AICHAT_DATA: join(root, 'tmp', '_data', 'no-such-server'), AICHAT_URL: `http://127.0.0.1:${port}` });
			assert.equal(r.code, 1, r.all);
			assert.match(r.stderr, /試験用のサーバーが立っていません/);
			assert.deepEqual(hits, [], '本番に届いている');
		} finally {
			server.close();
		}
	});
});

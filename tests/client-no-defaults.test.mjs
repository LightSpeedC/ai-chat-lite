/*
 * 既定値を持たないことを確かめる。
 *
 * 【決めごと】接続先 (--url / --port)が無く、環境変数 AICHAT_URL も無ければ、
 * どのコマンドもエラーで止まる。AICHAT_URL の使い方は client-aichat-url.test.mjs が見る。
 *
 * 既定を本番のポートにすると、テストのつもりで叩いたものが本番に入る。
 * 実際にそれが起きた。書き込まないコマンド (waiters)でも同じで、既定を本番に
 * すると「テストのつもりで数えた本数」を本番の本数として読み違え、
 * 「張っているから張らない」と判断して本番の待受けが 1 本も無いまま止まる。
 *
 * このテストは全コマンドを機械的に回す。コマンドを足したときに書き忘れると
 * ここで落ちる。1 つずつ手で確かめていると、足したものが漏れる。
 */
import './helpers/no-proxy-env.mjs';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { COMMANDS, ADMIN_COMMANDS } from '../src/client/options.mjs';
import { wrapId } from './helpers/cli-args.mjs';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const CLIENT = join(here, '..', 'src', 'client', 'chat.mjs');
const OPTIONS_SRC = join(here, '..', 'src', 'client', 'options.mjs');

/*
 * 置き場をテスト側に向ける。
 *
 * 接続先が無いので通信はしないが、wait は繋ぐ前に待受けの記録を開く。
 * 本番の置き場のままだと logs/client/ に残ってしまう (実際に残ったことがある)。
 */
const ENV = { ...process.env, AICHAT_DATA: join(here, '..', 'tmp', '_data', 'unit-no-defaults') };

const ME = 'test-no-defaults';

/**
 * コマンドを動かすのに最低限必要な引数。接続先は入れない。
 *
 * 接続先より先に弾かれるものがあると、確かめたいものが確かめられない。
 * ID・本文・対象・番号はここで埋める。
 */
const MINIMUM = {
	join: [wrapId(ME)],
	wait: [wrapId(ME), '--wait-sec', '1'],
	say: [wrapId(ME), '本文'],
	recent: [],
	who: [],
	waiters: [wrapId(ME)],
	unwait: [wrapId(ME)],
	dump: [],
	leave: [wrapId(ME)],
	archive: [wrapId(ME), 'room', 'test-room'],
	archives: [],
	restore: [wrapId(ME), '1'],
	rename: [wrapId(ME), 'connector', wrapId('test-from'), wrapId('test-to')],
	// 名乗る ID は要らない。接続先が無ければ、管理者トークンを探す前に止まる (i261124-02)
	admin: ['token', 'list'],
	restart: [wrapId(ME), '--yes'],
	// --yes を付けないと、接続先より先に「落とさない/再起動しない」で止まる。確かめたいのは接続先の不足
	shutdown: [wrapId(ME), '--yes'],
};

/*
 * 接続先を渡さない呼び出しは、繋ぐ前に止まる。だから待たされない。
 *
 * 逆に、繋がらないポートを渡すと 60 秒粘ってから諦める (wait は 10 分)。
 * このテストでは接続先を渡さないことで、粘りに入らせない。
 */
async function failing(args, env = ENV) {
	try {
		const ok = await run(process.execPath, [CLIENT, ...args], { env });
		assert.fail(`エラーにならなかった: ${args.join(' ')}\n${ok.stdout}`);
	} catch (err) {
		return { code: err.code, stderr: err.stderr ?? '', stdout: err.stdout ?? '' };
	}
}

describe('接続先に既定値が無い', () => {
	const all = [...COMMANDS, ...ADMIN_COMMANDS];

	test('確かめる対象が全コマンド分そろっている', () => {
		/*
		 * 定義にあるのに MINIMUM へ書き忘れると、そのコマンドは試されない。
		 * 「全部通った」のに実は試していなかった、という抜けを防ぐ。
		 */
		const missing = all.map((c) => c.name).filter((n) => MINIMUM[n] === undefined);
		assert.deepEqual(missing, [], `MINIMUM に無いコマンドがある: ${missing.join(' ')}`);

		const extra = Object.keys(MINIMUM).filter((n) => !all.some((c) => c.name === n));
		assert.deepEqual(extra, [], `定義に無いコマンドが MINIMUM にある: ${extra.join(' ')}`);
	});

	for (const c of [...COMMANDS, ...ADMIN_COMMANDS]) {
		test(`${c.name} は接続先を渡さないと終了コード 2 で止まる`, async () => {
			const { code, stderr } = await failing([c.name, ...MINIMUM[c.name]]);

			assert.equal(code, 2, `${c.name} が終了コード 2 で止まっていない`);
			assert.match(
				stderr,
				/(接続先が指定されていません|どこを見ている待受けを数えるかが指定されていません)/,
				`${c.name} が接続先の不足で止まっていない`
			);
		});
	}
});

describe('環境変数で渡せるのは、接続先の AICHAT_URL と管理者トークンだけ', () => {
	/*
	 * 名乗る ID とルームは、プロセス一覧に出ないと「動いている待受けがどの
	 * プロジェクトのものか」が分からなくなる。引数だけを受けると決めてある。
	 * 接続先は AICHAT_URL の 1 つだけを受ける (i261230-02、決定 100-A)。
	 */
	test('AICHAT_PORT を置いても接続先にはならない', async () => {
		const { code, stderr } = await failing(['who'], { ...ENV, AICHAT_PORT: '8787' });

		assert.equal(code, 2);
		assert.match(stderr, /接続先が指定されていません/);
	});

	/*
	 * 【なぜ必要か】
	 * OPTIONS (CLI オプションの定義)に port・url が有ることを確かめても、
	 * 「環境変数を読む口が無い」ことの検査にはならない (レビュー #19、
	 * i260908-05)。読む口が無いことは、ソース自体に process.env.AICHAT_*
	 * が現れないことでしか確かめられない
	 */
	test('AICHAT_ で始まる環境変数を読む口が、AICHAT_URL と AICHAT_ADMIN_TOKEN のほかに無い', () => {
		/*
		 * 例外は 2 つだけ。AICHAT_ADMIN_TOKEN (i261124-02) は、秘密の値を引数に書くと
		 * プロセス一覧に出てしまうため。AICHAT_URL (i261230-02) は、接続先を各プロジェクトの
		 * ファイルに書かずに済ませるため。名乗る ID・ルームには広げない。
		 */
		// i261216-01: chat.mjs は役目ごとに分けた。chat- で始まる 5 本を全部読む
		const clientDir = dirname(CLIENT);
		const clientFiles = readdirSync(clientDir).filter((f) => /^chat(-[a-z]+)?\.mjs$/.test(f) || ['waiters-pick.mjs', 'proc-list.mjs'].includes(f));
		assert.ok(clientFiles.length >= 5, `chat 系のファイルが足りない: ${clientFiles.join(' ')}`);
		const clientSrc = clientFiles.map((f) => readFileSync(join(clientDir, f), 'utf8')).join('\n');
		const optionsSrc = readFileSync(OPTIONS_SRC, 'utf8');
		const others = /process\.env\.AICHAT_(?!(ADMIN_TOKEN|URL)\b)/;
		assert.doesNotMatch(clientSrc, others, 'chat.mjs が AICHAT_ 系の環境変数を読んでいる');
		assert.doesNotMatch(optionsSrc, others, 'options.mjs が AICHAT_ 系の環境変数を読んでいる');
		assert.doesNotMatch(optionsSrc, /process\.env\.AICHAT_ADMIN_TOKEN/, '管理者トークンを読むのは chat.mjs だけ');
	});
});

describe('名乗る ID にも既定値が無い', () => {
	/*
	 * カレントのフォルダ名を自動で使わない。取り違えた名前で名乗ると
	 * connectors とログに残り、後から消せない。実際に ID は project フォルダ名と
	 * 一致しないものも使われている (一致を前提にできない)。
	 */
	test('書くコマンドは ID を渡さないと止まる', async () => {
		/*
		 * ID の確認は接続より先に走る。だから接続先を渡しても繋ぎに行かず、
		 * 粘りにも入らない。
		 */
		for (const name of ['join', 'wait', 'say', 'leave', 'restore', 'restart', 'shutdown', 'waiters', 'unwait']) {
			const { code, stderr } = await failing([name, '-p', '1']);

			// 2 = 使い方の誤り (options.mjs の取り決め)
			assert.equal(code, 2, `${name} が終了コード 2 で止まっていない`);
			assert.match(stderr, /名乗る ID が指定されていません/, `${name} が ID の不足で止まっていない`);
		}
	});

	test('読むだけのコマンドは ID を取らない', async () => {
		/*
		 * who / recent / dump / archives は名乗る必要がない。
		 * 接続先も渡さないので、止まる理由は接続先の不足だけになる。
		 * ID の不足で止まっていなければ、ID を求めていないと言える。
		 */
		for (const name of ['who', 'recent', 'dump', 'archives']) {
			const { stderr } = await failing([name]);

			assert.doesNotMatch(stderr, /名乗る ID が指定されていません/, `${name} が ID を求めている`);
			assert.match(stderr, /接続先が指定されていません/, `${name} が接続先で止まっていない`);
		}
	});
});

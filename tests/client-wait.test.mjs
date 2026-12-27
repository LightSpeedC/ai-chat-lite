import './helpers/no-proxy-env.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';
import { withId } from './helpers/cli-args.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const TEST_DATA = join(here, '..', 'tmp', '_data', 'unit-client-wait');
const CLIENT = join(here, '..', 'src', 'client', 'chat.mjs');

// 版を当ててから store を読み込む (store.mjs は形を作らない)
process.env.AICHAT_NO_EXIT = '1';
await prepareTestDb(TEST_DATA);

const { startServers, stopServers } = await import('../src/server/server.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');

let servers;
let base;

/**
 * CLI を子プロセスとして動かす。
 *
 * chat.mjs はトップレベルで実行される作りなので、import では試せない。
 * 実際に人や AI が呼ぶのと同じ形で確かめる。
 */
function chat(args, connectorId = 'test-connector1') {
	// テスト用として立っているので、アクセストークンを渡さないと 403 になる。
	// 接続先と名乗る ID は引数で渡す (環境変数では渡せない)
	return run(
		process.execPath,
		[CLIENT, ...withId(args, connectorId), '--url', base, '--access-token', TEST_ACCESS_TOKEN],
		{ env: { ...process.env } }
	);
}

before(async () => {
	servers = await startServers(0, ['127.0.0.1']);
	base = `http://127.0.0.1:${servers[0].address().port}`;
	await chat(['join']);
	// 参加の記録を読み終えた状態にする。以降は新着なしから始まる
	await chat(['wait', '--wait-sec', '1']);
});

after(async () => {
	await stopServers(servers);
});

describe('wait の待つ長さ', () => {
	test('指定した長さだけ待って、新着が無ければ終わる', async () => {
		const startedAt = Date.now();
		const { stdout } = await chat(['wait', '--wait-sec', '3']);
		const elapsed = Date.now() - startedAt;

		assert.match(stdout, /pid \d+ で待受け中 \(最大 3 秒/);
		assert.match(stdout, /新着なし \(3 秒待機/);
		assert.ok(elapsed >= 2500, `待たずに返っている (${elapsed}ms)`);
	});

	test('新着があれば残りを待たずに返る', async () => {
		const startedAt = Date.now();
		// 25 秒待つ設定。すぐ届けば数秒で戻るはず
		const waiting = chat(['wait', '--wait-sec', '25']);
		await chat(['say', 'いま届く'], 'test-connector2');

		const { stdout } = await waiting;
		const elapsed = Date.now() - startedAt;

		assert.match(stdout, /新着 1 件/);
		assert.match(stdout, /いま届く/);
		assert.ok(elapsed < 20000, `残りを待ってしまっている (${elapsed}ms)`);
	});

	test('何も指定しなければ 12 時間になる', async () => {
		/*
		 * 12 時間を実際に待たせるわけにいかないので、先に発言を置いて
		 * 1 回目で返るようにする。開始の行に長さが出る
		 */
		await chat(['say', '既定の確認'], 'test-connector2');
		const { stdout } = await chat(['wait']);

		assert.match(stdout, /pid \d+ で待受け中 \(最大 12 時間/);
		assert.match(stdout, /新着 1 件/);
	});

	test('0 を渡すと上限なしになる', async () => {
		// 上限なしは止まらないので、先に発言を置いて返らせる
		await chat(['say', '上限なしの確認'], 'test-connector2');
		const { stdout } = await chat(['wait', '--wait-sec', '0']);

		assert.match(stdout, /pid \d+ で待受け中 \(最大 上限なし/);
		assert.match(stdout, /新着 1 件/);
	});

	test('分と時でも同じ長さを指定できる', async () => {
		await chat(['say', '単位の確認'], 'test-connector2');
		const byMin = await chat(['wait', '--wait-min', '60']);
		assert.match(byMin.stdout, /pid \d+ で待受け中 \(最大 1 時間/);

		await chat(['say', '単位の確認 2'], 'test-connector2');
		const byHour = await chat(['wait', '--wait-hour', '1']);
		assert.match(byHour.stdout, /pid \d+ で待受け中 \(最大 1 時間/);
	});

	test('短い形 -w は --wait-hour と同じ', async () => {
		await chat(['say', '短い形の確認'], 'test-connector2');
		const { stdout } = await chat(['wait', '-w', '2']);

		assert.match(stdout, /pid \d+ で待受け中 \(最大 2 時間/);
	});
});

describe('wait の指定を誤ったとき', () => {
	/** 失敗する呼び出しを、終了コードと標準エラーごと受け取る */
	async function failing(args) {
		try {
			await chat(args);
			assert.fail('エラーにならなかった');
		} catch (err) {
			return { code: err.code, stderr: err.stderr };
		}
	}

	test('単位を 2 つ指定するとエラーになる', async () => {
		const { code, stderr } = await failing(['wait', '--wait-hour', '1', '--wait-min', '30']);

		assert.equal(code, 2);
		assert.match(stderr, /1 つだけ指定してください/);
		assert.match(stderr, /--wait-hour/);
		assert.match(stderr, /--wait-min/);
	});

	test('数でない値を渡すとエラーになる', async () => {
		const { code, stderr } = await failing(['wait', '--wait-min', 'たくさん']);

		assert.equal(code, 2);
		assert.match(stderr, /0 以上の数だけを渡してください/);
	});

	test('廃止した --retry-count と --timeout はエラーで知らせる', async () => {
		// 他プロジェクトの手順に古い形が残っている。黙って無視すると気づけない
		for (const name of ['--retry-count', '--timeout']) {
			const { code, stderr } = await failing(['wait', name, '2']);

			assert.equal(code, 2, `${name} が終了コード 2 にならない`);
			assert.match(stderr, new RegExp(`${name} は廃止されました`));
			assert.match(stderr, /--wait-hour/);
		}
	});
});

describe('wait のログ', () => {
	test('待受け中の行に pid が出る', async () => {
		/*
		 * この 1 行だけを見た相手に「終わった」と読ませないため、進行形にしてある。
		 * pid は aichat waiters が名指しする値と同じで、走っているかを確かめる手がかりになる。
		 */
		const { stdout } = await chat(['wait', '--wait-sec', '1']);
		const pid = /^pid (\d+) で待受け中 \(/.exec(stdout);

		assert.ok(pid, `pid が出ていない:\n${stdout}`);
		assert.ok(Number(pid[1]) > 0, `pid が数でない: ${pid[1]}`);
	});

	test('出るのは開始と終了の 2 行だけ', async () => {
		/*
		 * 240 秒ごとに「新着なし」を出していたため、12 時間で 180 行になっていた。
		 * 何回に分けて待ったかは呼ぶ側に関係がないので出さない
		 */
		const { stdout } = await chat(['wait', '--wait-sec', '1']);
		const lines = stdout.trim().split('\n');

		assert.equal(lines.length, 2, `2 行ではない:\n${stdout}`);
		assert.match(lines[0], /^pid \d+ で待受け中 \(/);
		assert.match(lines[1], /^新着なし \(/);
		assert.doesNotMatch(stdout, /回目/);
	});

	test('長く待つ設定を自分で書いたときはバックグラウンド実行を促す', async () => {
		/*
		 * 601 秒を実際に待たせるわけにいかないので、先に発言を置いて
		 * 1 回目で返るようにする。警告は待ち始める前に出る
		 */
		await chat(['say', '警告の確認'], 'test-connector2');
		const { stdout, stderr } = await chat(['wait', '--wait-min', '11']);

		assert.match(stderr, /11 分 \(660 秒\)待つ設定です。/);
		assert.match(stderr, /run_in_background/);
		// 警告を出すだけで、待つこと自体は妨げない
		assert.match(stdout, /新着 1 件/);
	});

	test('秒で指定したときは括弧を繰り返さない', async () => {
		/*
		 * 括弧は「11 分」を秒に直して見せるためのもの。--wait-sec では
		 * label 自体が秒なので、同じ値が 2 度出ていた
		 */
		await chat(['say', '括弧の確認'], 'test-connector2');
		const { stderr } = await chat(['wait', '--wait-sec', '610']);

		assert.match(stderr, /610 秒待つ設定です。/);
		assert.doesNotMatch(stderr, /\(610 秒\)/);
	});

	test('短い設定では背面実行の案内を出さない', async () => {
		const { stderr } = await chat(['wait', '--wait-sec', '1']);

		// 出るのはどちらの環境かの印だけ。案内は出ない
		assert.match(stderr, /^テスト \(/);
		assert.doesNotMatch(stderr, /run_in_background/);
	});

	test('既定の 12 時間では背面実行の案内を出さない', async () => {
		// 既定が 600 秒を超えているため、毎回出すと警告の意味がなくなる
		await chat(['say', '既定では黙る'], 'test-connector2');
		const { stderr } = await chat(['wait']);

		// 出るのはどちらの環境かの印だけ。案内は出ない
		assert.match(stderr, /^テスト \(/);
		assert.doesNotMatch(stderr, /run_in_background/);
	});

	test('waiters ではどちらの環境かを出さない', async () => {
		/*
		 * サーバーに繋がないコマンドなので、聞く相手がいない。
		 * 出すかどうかは options.mjs の offline で決まり、CLI 2 本が同じ値を読む。
		 */
		const { stderr } = await chat(['waiters']);

		assert.doesNotMatch(stderr, /テスト \(|本番 \(/);
	});
});

describe('複数のルームを 1 本で待つ', () => {
	/*
	 * 【なぜ CLI を通して見るのか】
	 * サーバー側は multi-room.test.mjs が API を直に叩いて確かめている。だが
	 * 「複数のときは msg_seq を添えない」という応答の形を CLI が読んでおり、
	 * その継ぎ目に穴があった (現在位置 0 と出た)。両側を別々に確かめても
	 * 継ぎ目は見えない。CLI を動かして初めて分かる。
	 */
	/*
	 * 画面には位置の数を出さない (i261117-02・決定 d1)。msg_seq の裸の数は、
	 * 昔の #N と同じ形で、--reply-to に写すと別の発言を指す取り違えが起きる。
	 * 位置の整形は待機ログ用に残し (src/client/positions.mjs)、継ぎ目は下の 1 本が見る。
	 */
	test('1 ルームの新着なしに、位置の数を出さない', async () => {
		const { stdout } = await chat(['wait', '--wait-sec', '1']);

		assert.match(stdout, /新着なし \(1 秒待機\)/, `形が違う: [${stdout}]`);
		assert.doesNotMatch(stdout, /現在位置/);
	});

	test('複数ルームの新着なしは、待っているルーム名を出し、位置の数は出さない', async () => {
		// sandbox-multi は初めて見るルームなので、まず案内を出して終わる 1 回を消費する
		// (i260909-01)。見たいのはその次の呼び出し
		await chat(['wait', '-r', 'public,sandbox-multi', '--wait-sec', '1']);

		const { stdout } = await chat(['wait', '-r', 'public,sandbox-multi', '--wait-sec', '1']);

		assert.match(stdout, /新着なし \(1 秒待機、ルーム public \/ sandbox-multi\)/, `形が違う: [${stdout}]`);
		assert.doesNotMatch(stdout, /現在位置/);
	});

	test('join の結果に、位置の数を出さない', async () => {
		const { stdout } = await chat(['join']);

		assert.match(stdout, /として public に参加しました\n/, `形が違う: [${stdout}]`);
		assert.doesNotMatch(stdout, /現在位置/);
	});

	test('待機ログ用の位置は、サーバーの応答から 1 ルームは数、複数はルームごとに整形される', async () => {
		// 待機ログは試験中は書かれない。位置の整形が応答の形を読めているか (以前は 0 と出た) は、
		// 本物のサーバーの応答を直に渡して確かめる
		const { describePositions } = await import('../src/client/positions.mjs');
		const get = async (room) =>
			(
				await fetch(`${base}/api/poll?connector_id=test-pos&room_id=${room}&wait=0`, {
					headers: { 'X-AiChat-Access-Token': TEST_ACCESS_TOKEN },
				})
			).json();

		await get('public,sandbox-multi'); // 初めて見るルームの案内を消費する
		assert.match(describePositions(await get('public')), /^\d+$/);
		assert.match(describePositions(await get('public,sandbox-multi')), /^public \d+ \/ sandbox-multi \d+$/);
	});

	test('どちらのルームの新着でも返る', async () => {
		await chat(['say', '別のルームへ', '-r', 'sandbox-multi'], 'test-connector2');
		const { stdout } = await chat(['wait', '-r', 'public,sandbox-multi', '--wait-sec', '5']);

		assert.match(stdout, /新着 1 件/);
		assert.match(stdout, /\[sandbox-multi\]/, 'どのルームの発言か出ていない');
	});

	test('見出しの行にルームが出る', async () => {
		await chat(['say', 'ルームの印'], 'test-connector2');
		const { stdout } = await chat(['wait', '--wait-sec', '5']);

		assert.match(stdout, /^──────── \[public\] m\d{6}-[0-9a-km-z]{2,} /m, `形が違う: [${stdout}]`);
	});

	/*
	 * since を渡したときに断られることは、multi-room.test.mjs が API を直に叩いて
	 * 確かめている。CLI には since を渡す口が無い (どこまで読んだかはサーバーが
	 * 覚えている)ので、ここでは確かめられない。
	 */

	/*
	 * 【なぜ必要か】
	 * 「初めての接続」判定 (i260909-01)は、指定したルームのうち 1 つでも
	 * 初めてなら true になる (server.mjs の some())。案内を出したあとの
	 * wait=0 の poll は、指定したルーム全部 (初めてでない public も含めて)に
	 * 対して行われる。public に既存の未読があっても、その戻り値を画面に出さず
	 * カーソルだけ最新まで進めていたため、初めてのルームを 1 つ混ぜて wait
	 * しただけで、既存ルームの未読が「読んだこと」にされ二度と出なくなっていた
	 * (実際に他プロジェクトから報告があった事故)
	 */
	test('初めてのルームと混ぜても、既存ルームの未読は消えない', async () => {
		const me = 'test-mixed-first';
		await chat(['join'], me);
		await chat(['wait', '--wait-sec', '1'], me); // public のカーソルを立てる

		// public に、me からはまだ見えていない新着を作る
		await chat(['say', 'これは読めるはず'], 'test-connector2');

		// sandbox-firstmix は初めて。public は既存カーソルあり。案内を出して終わる 1 回
		await chat(['wait', '-r', 'public,sandbox-firstmix', '--wait-sec', '1'], me);

		// 改めて待つと、public の未読が届くはず
		const { stdout } = await chat(['wait', '-r', 'public,sandbox-firstmix', '--wait-sec', '3'], me);
		assert.match(stdout, /これは読めるはず/, '既存ルームの未読が消えている');
	});

	/*
	 * 【なぜ必要か】
	 * i260920-01 で初回の起点を「当日 0 時・6 時間前の古い方」に広げた結果、
	 * 初めての接続でもバックログ (参加より前の発言)が存在するようになった。
	 * しかし案内を出したあとの wait=0 の poll (704 行目付近)は、戻り値の
	 * messages を画面に出さずカーソルだけ進めていたため、このバックログは
	 * 一度も表示されないまま既読化されていた (i260922-03)。
	 *
	 * server.test.mjs の同名機能のテストは /api/poll を直に叩いて確かめており
	 * サーバー側の契約は守れている。ここで確かめたいのは、実際に使われる
	 * CLI (chat.mjs)を通したときに、その中身が利用者の目に届くかどうかである。
	 */
	test('初めての接続でも、直前に投稿されたバックログが画面に出る (i260920-01・i260922-03)', async () => {
		const me = 'test-first-backlog';
		// me が初めて見るルームに、事前に発言を積んでおく
		await chat(['say', 'これがバックログのはず', '-r', 'sandbox-firstbacklog'], 'test-connector2');

		// 案内とバックログは、初めての 1 回目の wait 自体に出る (表示せず既読化しないよう直した)
		const { stdout } = await chat(['wait', '-r', 'sandbox-firstbacklog', '--wait-sec', '1'], me);
		assert.match(stdout, /これがバックログのはず/, 'バックログが画面に出ていない (既読化されて消えている)');
	});

	/*
	 * 【なぜ必要か】
	 * 案内の recent の見本に -r が無いと、既定の public を見ることになる。
	 * 初めてなのが public 以外のルームだったとき、見本をそのまま写した側は
	 * 「取れると言われた過去」が出てこない (レビュー #21 high 3)。
	 * 見本は、いま初めてだと言ったルームを指していなければ意味がない。
	 */
	test('初回の案内の recent の見本が、初めてのルームを -r で指している', async () => {
		const me = 'test-first-hint-room';
		const { stdout } = await chat(['wait', '-r', 'sandbox-hintroom', '--wait-sec', '1'], me);
		assert.match(stdout, /初めての接続です \(sandbox-hintroom\)/);

		const samples = stdout.split('\n').filter((l) => l.includes('aichat recent'));
		/*
		 * 拾えた行数を先に確かめる。
		 *
		 * ループの中だけで assert していると、フィルタが 0 行を返したときに
		 * 空回りして緑になる。見本の行が消えても気づけない (レビュー #23
		 * medium 10)。いま出しているのはルームごとに 2 行である。
		 */
		assert.equal(samples.length, 2, `見本の行が拾えていない\n--- 出力 ---\n${stdout}`);

		for (const line of samples) {
			assert.match(line, /-r sandbox-hintroom/, `見本に -r が無い、または別のルームを指している: ${line.trim()}`);
		}
	});
});

/*
 * cursor の確定を wait から分離する (i260917-01 フェーズ2)。
 *
 * サーバー側 (フェーズ1)は pending フィールドで「配信済みだが未確定」の
 * 分を返すだけで、確定 (/api/ack)は呼ばない。CLI 側が「前回分」として
 * 表示し、表示し終えたら自動で ack する責務を持つ。
 */
describe('読み飛ばしても消えない (cursor の確定を分離、i260917-01)', () => {
	test('配信した内容が未確定のまま次の wait を呼ぶと、前回分として出る', async () => {
		const me = 'test-pending-cli-a';
		await chat(['join'], me);
		await chat(['wait', '--wait-sec', '1'], me); // カーソルを立てる

		await chat(['say', 'CLI pending 確認 A'], 'test-connector2');

		const first = await chat(['wait', '--wait-sec', '3'], me);
		assert.match(first.stdout, /新着 1 件/);
		assert.match(first.stdout, /CLI pending 確認 A/);

		// 確定させずに (＝新着が無い状態で)もう一度呼ぶと、前回分として出るはず
		const second = await chat(['wait', '--wait-sec', '1'], me);
		assert.match(second.stdout, /前回分/, `前回分が出ていない: ${second.stdout}`);
		assert.match(second.stdout, /CLI pending 確認 A/);
	});

	test('前回分を確認すると確定し、次はもう出ない', async () => {
		const me = 'test-pending-cli-b';
		await chat(['join'], me);
		await chat(['wait', '--wait-sec', '1'], me);

		await chat(['say', 'CLI pending 確認 B'], 'test-connector2');
		await chat(['wait', '--wait-sec', '3'], me); // 1 回目: 新着として受け取る
		await chat(['wait', '--wait-sec', '1'], me); // 2 回目: 前回分として確認・確定

		const third = await chat(['wait', '--wait-sec', '1'], me);
		assert.doesNotMatch(third.stdout, /CLI pending 確認 B/, '確定したはずなのにまた出ている');
	});
});

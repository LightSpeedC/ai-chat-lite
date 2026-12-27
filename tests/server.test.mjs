import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';
import { installTestAdmin } from './helpers/admin.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TEST_DATA = join(here, '..', 'tmp', '_data', 'unit-server');

// 版を当ててから store を読み込む (store.mjs は形を作らない)
// admin/exit を叩いてもテストのプロセスを落とさない
process.env.AICHAT_NO_EXIT = '1';
// 離脱を積むまでの猶予。既定の 5 秒だとテストが待たされる
process.env.AICHAT_LEAVE_GRACE_MS = '150';
await prepareTestDb(TEST_DATA);

const { startServers, stopServers, sweepOffline, SSE_CATCHUP_MAX } = await import('../src/server/server.mjs');
const hub = await import('../src/server/hub.mjs');
const store = await import('../src/server/store.mjs');
const { jstBefore } = await import('../src/server/time.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');
const { serveStatic } = await import('../src/server/serve.mjs');

let servers;
let base;

before(async () => {
	// ポート 0 で起動すると空いているポートが割り当てられる。固定ポートだと
	// 開発中のサーバーとぶつかる
	servers = await startServers(0, ['127.0.0.1']);
	base = `http://127.0.0.1:${servers[0].address().port}`;
});

after(async () => {
	await stopServers(servers);
});

/*
 * 合図を付けて叩く。
 *
 * このテストは置き場を差し替えて動くのでテスト用として立ち、
 * サーバーは合図を持たない相手を断る。付けないと 403 になる。
 */
// exit の試験が通るよう、管理者トークン (local) を付ける (i261124-02)
const admin = await installTestAdmin(join(TEST_DATA, 'admin'));
const AUTH = { 'X-AiChat-Access-Token': TEST_ACCESS_TOKEN, ...admin.headers };

async function post(path, body) {
	const res = await fetch(base + path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...AUTH },
		body: JSON.stringify(body),
	});
	return { status: res.status, json: await res.json() };
}

async function get(path) {
	const res = await fetch(base + path, { headers: AUTH });
	return { status: res.status, json: await res.json() };
}

test('join すると現在位置と参加者一覧が返る', async () => {
	const { status, json } = await post('/api/join', { connector_id: 'test-connector1', connector_role: 'ai' });
	assert.equal(status, 200);
	assert.equal(json.connector_id, 'test-connector1');
	assert.equal(json.room_id, 'public');
	assert.ok(json.msg_seq >= 1, '参加を知らせるメッセージが積まれている');
	assert.equal(json.connectors.length, 1);
	// join は登録するだけで接続は張らない (接続を張るのは poll と events)。
	// このため直後は grace になる。オフラインではない
	assert.equal(json.connectors[0].status, 'grace');
	assert.equal(json.connectors[0].online, true);
	assert.equal(json.connectors[0].connected, false);
});

test('参加はログにも残る', async () => {
	const { json } = await get('/api/history?limit=10');
	const joined = json.messages.find((m) => m.msg_kind === 'join');
	assert.ok(joined, 'join のメッセージが無い');
	assert.equal(joined.msg_body, 'test-connector1 が参加しました');
});

test('say で投稿できる', async () => {
	const { status, json } = await post('/api/say', {
		from_connector_id: 'test-connector1',
		msg_body: '変換が通りました',
	});
	assert.equal(status, 200);
	assert.equal(json.from_connector_id, 'test-connector1');
	assert.equal(json.msg_kind, 'say');
	assert.equal(json.room_id, 'public');
	assert.equal(json.to_connector_id, null);
	assert.match(json.sent_at, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
});

test('名指しできる', async () => {
	const { json } = await post('/api/say', {
		from_connector_id: 'test-connector1',
		to_connector_id: 'test-human',
		msg_body: '確認をお願いします',
	});
	assert.equal(json.to_connector_id, 'test-human');
});

test('poll は新着があれば待たずに返る', async () => {
	const started = Date.now();
	const { json } = await get('/api/poll?room_id=public&since=0&wait=10');
	assert.ok(json.messages.length > 0);
	assert.ok(Date.now() - started < 1000, '待たずに返るはず');
	assert.equal(json.msg_seq, json.messages[json.messages.length - 1].msg_seq);
});

test('poll は新着が無ければ待ち、投稿があると起きる', async () => {
	const { json: latest } = await get('/api/history?limit=1');
	const since = latest.messages[0].msg_seq;

	const started = Date.now();
	const polling = get(`/api/poll?connector_id=test-waiter&room_id=public&since=${since}&wait=10`);

	// 待ち始めたことを確かめてから投稿する
	await new Promise((r) => setTimeout(r, 150));
	assert.equal(hub.stats().waiters, 1, '待機に入っていない');

	await post('/api/say', { from_connector_id: 'test-connector1', msg_body: '起こします' });
	const { json } = await polling;

	assert.equal(json.messages.length, 1);
	assert.equal(json.messages[0].msg_body, '起こします');
	assert.ok(Date.now() - started < 5000, '投稿ですぐ起きるはず');
	assert.equal(hub.stats().waiters, 0, '待機が残っている');
});

test('poll は時間切れでも空で返る (着信なしと区別できる)', async () => {
	const { json: latest } = await get('/api/history?limit=1');
	const since = latest.messages[0].msg_seq;

	const started = Date.now();
	const { status, json } = await get(`/api/poll?room_id=public&since=${since}&wait=1`);

	assert.equal(status, 200);
	assert.deepEqual(json.messages, []);
	assert.equal(json.msg_seq, since, 'カーソルは進まない');
	assert.ok(Date.now() - started >= 900, '指定した秒数は待つ');
});

test('待っている間はオンライン扱いになる', async () => {
	const polling = get('/api/poll?connector_id=test-waiter&room_id=public&since=99999&wait=2');
	await new Promise((r) => setTimeout(r, 150));

	const { json } = await get('/api/connectors');
	const waiter = json.connectors.find((u) => u.connector_id === 'test-waiter');
	assert.equal(waiter.status, 'online');
	assert.equal(waiter.connected, true);

	await polling;

	const { json: after } = await get('/api/connectors');
	const gone = after.connectors.find((c) => c.connector_id === 'test-waiter');
	assert.equal(gone.connected, false, '待機が終われば接続は無い');
	assert.equal(gone.status, 'grace', 'ただし猶予の内なのでオフラインではない');
});

/*
 * 【なぜ必要か】
 * close は印を付けるだけで、接続を戻すのは待ち終えた後の finally だった。
 * そのルームに新着が無ければ最大 240 秒はそのまま数えられ、オフラインに
 * なるのは猶予 90 秒を足した 330 秒後になる。「90 秒でオフライン」を読んだ
 * 相手が、生死を読み違える。
 */
test('待受けを切れば、待ち切る前に接続が外れる', async () => {
	// get() は signal を取らないので、ここだけ fetch を直に使う
	const controller = new AbortController();
	const polling = fetch(`${base}/api/poll?connector_id=test-cut&room_id=public&since=99999&wait=10`, {
		headers: AUTH,
		signal: controller.signal,
	}).catch(() => {});
	await new Promise((r) => setTimeout(r, 150));

	const { json } = await get('/api/connectors');
	const before = json.connectors.find((u) => u.connector_id === 'test-cut');
	assert.equal(before.connected, true, '待っている間は接続として数える');

	assert.ok(hub.stats().waiters >= 1, '待機が hub に入っている');

	controller.abort();
	await polling;
	// 切れたことがサーバーに届くのを待つ。待ち切る 10 秒よりずっと短い
	await new Promise((r) => setTimeout(r, 250));

	const { json: after } = await get('/api/connectors');
	const cut = after.connectors.find((c) => c.connector_id === 'test-cut');
	assert.equal(cut.connected, false, '切っても接続として数え続けている');
	assert.equal(cut.status, 'grace', '猶予の内なのでオフラインにはしない');
	assert.equal(hub.stats().waiters, 0, '切れても待機が hub に居座っている');
});

test('別のルームには届かない', async () => {
	// ルーム名の接頭辞は sandbox- (テストデータの規約)
	await post('/api/say', { room_id: 'sandbox-other', from_connector_id: 'test-connector1', msg_body: '別室' });
	const { json } = await get('/api/history?room_id=sandbox-other&limit=10');
	assert.equal(json.messages.length, 1);
	assert.equal(json.messages[0].msg_body, '別室');
});

/*
 * 【なぜ必要か】
 * 既定のルーム (public)は参加時の行き先になっているため、片付けると
 * 誰も参加できなくなる。ガード自体は server.mjs にあるが、それを通る
 * テストが無かった (status.html は archive.test.mjs に帰していたが、
 * archive.test.mjs は store.mjs を直接叩くだけで、このガードは HTTP
 * ハンドラ層にしかない)。レビュー #19、i260908-05
 */
test('既定のルームは archive で断る', async () => {
	const { status, json } = await post('/api/admin/archive', {
		kind: 'room',
		id: 'public',
		connector_id: 'test-connector1',
		confirm: 'public',
	});
	assert.equal(status, 400);
	assert.match(json.error, /public は片付けられません/);
});

describe('参加者の ID を付け替える (i260909-02)', () => {
	/*
	 * 【なぜ必要か】
	 * ID は connectors ・ cursors ・ messages ・ archives に散っており、手で
	 * SQL を書くと洗い出しから毎回やり直しになる。API にすれば漏れようがない。
	 *
	 * 待受けが走っている間は断る。走らせたまま付け替えると、その待受けは古い ID
	 * で poll し続け、新しい ID のカーソルを見ない。届いているつもりで届かない。
	 */
	test('下見は 4 テーブルの件数を返す', async () => {
		await post('/api/join', { connector_id: 'test-rn-preview', connector_role: 'ai' });
		await post('/api/say', { from_connector_id: 'test-rn-preview', msg_body: '下見の対象' });

		const { status, json } = await get('/api/admin/rename-preview?from=test-rn-preview');

		assert.equal(status, 200);
		assert.equal(json.connectors, 1);
		assert.ok(json.messages_from >= 1);
	});

	test('居ない ID の下見は 400', async () => {
		const { status, json } = await get('/api/admin/rename-preview?from=test-rn-nobody');

		assert.equal(status, 400);
		assert.match(json.error, /居ません|ありません/);
	});

	test('付け替えると新しい ID で見え、読んだ位置も引き継ぐ', async () => {
		await post('/api/join', { connector_id: 'test-rn-a', connector_role: 'ai' });
		const said = await post('/api/say', { from_connector_id: 'test-rn-a', msg_body: '付け替え前' });
		await get(`/api/poll?connector_id=test-rn-a&room_id=public&since=${said.json.msg_seq - 1}&wait=0`);
		const before = store.getCursor('test-rn-a', 'public');
		assert.ok(before > 0, '前提: 読んだ位置がある');

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-a',
			to: 'test-rn-renamed',
			connector_id: 'test-connector1',
			confirm: 'test-rn-a',
		});

		assert.equal(status, 200);
		assert.equal(json.from, 'test-rn-a');
		assert.equal(json.to, 'test-rn-renamed');
		assert.ok(store.getConnector('test-rn-renamed'), '新しい ID で見えない');
		assert.equal(store.getCursor('test-rn-renamed', 'public'), before, '読んだ位置が引き継がれていない');
	});

	test('confirm が旧 ID と違えば断る', async () => {
		await post('/api/join', { connector_id: 'test-rn-confirm', connector_role: 'ai' });

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-confirm',
			to: 'test-rn-confirm2',
			connector_id: 'test-connector1',
			confirm: 'まちがい',
		});

		assert.equal(status, 400);
		assert.match(json.error, /confirm/);
	});

	test('新しい ID が既に使われていれば断る', async () => {
		await post('/api/join', { connector_id: 'test-rn-b', connector_role: 'ai' });
		await post('/api/join', { connector_id: 'test-rn-taken', connector_role: 'ai' });

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-b',
			to: 'test-rn-taken',
			connector_id: 'test-connector1',
			confirm: 'test-rn-b',
		});

		assert.equal(status, 400);
		assert.match(json.error, /既に使われています/);
	});

	/*
	 * 【なぜ必要か】
	 * 書式は rename :<自分のID>: connector :<旧>: :<新>: で、自分の ID を自分で
	 * 付け替えるのが主用途。ところが知らせを積むときに使う byConnectorId は
	 * 呼び出し側が名乗った ID (自己改名なら旧 ID)で、postSystemMessage は
	 * connectors の存在を見ずに messages へ素通しする。
	 *
	 * そのため付け替えた直後に、旧 ID を差出人とする発言が 1 件だけ新たに積まれ、
	 * store.mjs のコメントが挙げる失敗形「発言は見えるのに参加者一覧にいない」を
	 * rename 自身の手で作っていた。さらに previewRename(旧 ID) が 1 件返すので、
	 * 実体の無い旧 ID をもう一度 rename できてしまう (レビュー #22 medium 5)。
	 *
	 * 既存の rename テストは 6 件とも connector_id を別人にしていたため、この
	 * 経路を 1 件も通していなかった。
	 */
	test('自己改名でも、知らせの差出人が旧 ID で残らない', async () => {
		const from = 'test-rn-self';
		const to = 'test-rn-self-new';
		await post('/api/join', { connector_id: from, connector_role: 'ai' });
		await post('/api/say', { from_connector_id: from, msg_body: '自己改名の前' });

		// 名乗る ID も付け替える対象と同じにする (これが主用途)
		const { status } = await post('/api/admin/rename', {
			from,
			to,
			connector_id: from,
			confirm: from,
		});
		assert.equal(status, 200);

		// 旧 ID の記録が 1 件も残っていないこと
		const counts = store.previewRename(from);
		const total =
			counts.connectors + counts.cursors + counts.messages_from + counts.messages_to +
			counts.archives + counts.archive_targets;
		assert.equal(total, 0, `旧 ID の記録が残っている: ${JSON.stringify(counts)}`);

		// 知らせは新しい ID から出ていること
		const { json } = await get('/api/history?limit=5');
		const notice = json.messages.find((m) => m.msg_body.includes(`${from} を ${to} に付け替えた`));
		assert.ok(notice, '付け替えの知らせが積まれていない');
		assert.equal(notice.from_connector_id, to, '知らせの差出人が旧 ID のまま');
	});

	test('待受けが走っている間は断る', async () => {
		await post('/api/join', { connector_id: 'test-rn-busy', connector_role: 'ai' });
		await post('/api/say', { from_connector_id: 'test-rn-busy', msg_body: '待受け中に付け替える' });

		// 待受けを張ったまま付け替えようとする
		const polling = get('/api/poll?connector_id=test-rn-busy&room_id=public&since=99999&wait=3');
		await new Promise((r) => setTimeout(r, 300));

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-busy',
			to: 'test-rn-busy2',
			connector_id: 'test-connector1',
			confirm: 'test-rn-busy',
		});

		assert.equal(status, 400);
		assert.match(json.error, /待受け|接続/);

		// 待ちっぱなしにしない
		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: '起こす' });
		await polling;
	});

	// i261110-02: 既にある ID へまとめる。merge を明示したときだけ受ける
	test('merge を付ければ、既にある ID へまとめる', async () => {
		await post('/api/join', { connector_id: 'test-rn-m-old', connector_role: 'ai' });
		await post('/api/join', { connector_id: 'test-rn-m-new', connector_role: 'ai' });
		await post('/api/say', { from_connector_id: 'test-rn-m-old', msg_body: '旧 ID の発言' });

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-m-old',
			to: 'test-rn-m-new',
			connector_id: 'test-connector1',
			confirm: 'test-rn-m-old',
			merge: true,
		});

		assert.equal(status, 200, JSON.stringify(json));
		assert.equal(json.merged, true, 'まとめたことが返っていない');
		assert.equal(store.getConnector('test-rn-m-old'), undefined, '旧 ID が残っている');
		assert.ok(store.getConnector('test-rn-m-new'), 'まとめ先が消えている');
	});

	/*
	 * 【なぜ必要か】
	 * まとめ先の待受けが走っていると、その待受けはまとめる前の読んだ位置で
	 * 動き続け、寄せた位置を見ない。旧 ID と同じく、先に止めてもらう。
	 */
	test('まとめ先の待受けが走っている間も断る', async () => {
		await post('/api/join', { connector_id: 'test-rn-mb-old', connector_role: 'ai' });
		await post('/api/join', { connector_id: 'test-rn-mb-new', connector_role: 'ai' });
		await post('/api/say', { from_connector_id: 'test-rn-mb-old', msg_body: 'まとめる前' });

		const polling = get('/api/poll?connector_id=test-rn-mb-new&room_id=public&since=99999&wait=3');
		await new Promise((r) => setTimeout(r, 300));

		const { status, json } = await post('/api/admin/rename', {
			from: 'test-rn-mb-old',
			to: 'test-rn-mb-new',
			connector_id: 'test-connector1',
			confirm: 'test-rn-mb-old',
			merge: true,
		});

		assert.equal(status, 400);
		assert.match(json.error, /待受け|接続/);
		assert.ok(store.getConnector('test-rn-mb-old'), '断ったのに旧 ID が消えている');

		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: '起こす' });
		await polling;
	});
});

describe('片付けたものの見え方', () => {
	/*
	 * history と dump で見え方が違うことを確かめる。
	 *
	 * history は読むための道なので片付けたものを出さない。dump は中身を
	 * 確かめるためのものなので出す。同じ入口に旗で分けると、旗の付け忘れで
	 * 読む側に混ざる。
	 */
	let seq;

	before(async () => {
		await post('/api/say', {
			room_id: 'sandbox-archived',
			from_connector_id: 'test-connector1',
			msg_body: '片付ける発言',
		});
		const { json } = await post('/api/admin/archive', {
			kind: 'room',
			id: 'sandbox-archived',
			connector_id: 'test-connector1',
			confirm: 'sandbox-archived',
			description: '対象が消えない説明',
		});
		seq = json.archived_seq;
	});

	test('history には出ない', async () => {
		const { json } = await get('/api/history?room_id=sandbox-archived&limit=10');
		assert.deepEqual(json.messages, []);
	});

	test('dump には出る。ルームで絞らず全件返る', async () => {
		const { status, json } = await get('/api/dump');
		assert.equal(status, 200);
		assert.equal(json.count, json.messages.length);

		const gone = json.messages.filter((m) => m.room_id === 'sandbox-archived');
		assert.equal(gone.length, 1, 'dump から消えている');
		assert.equal(gone[0].archived_seq, seq, 'archived_seq が入っていない');

		// 全ルームが混ざっていること (room_id で絞っていない)
		assert.ok(new Set(json.messages.map((m) => m.room_id)).size >= 2);
	});

	test('片付けの知らせが、どの操作かを持っている', async () => {
		/*
		 * 画面はこの番号を見て「戻す」ボタンを出す。本文は --description で
		 * 書き換えられるため、番号を本文から拾うことはできない。
		 */
		const { json } = await get('/api/history?room_id=public&limit=20');
		const notice = json.messages.filter((m) => m.msg_kind === 'archive').pop();

		assert.ok(notice, 'archive の知らせが無い');
		assert.equal(notice.ref_archived_seq, seq);
		assert.equal(notice.archived_seq, null, '知らせ自身は片付けられていない');
	});

	test('archives には対象が説明とは別に残る', async () => {
		const { json } = await get('/api/admin/archives');
		const row = json.archives.find((a) => a.archived_seq === seq);

		assert.equal(row.archive_kind, 'room');
		assert.equal(row.archive_id, 'sandbox-archived');
		assert.equal(row.description, '対象が消えない説明');
	});

	test('戻せば history に出る', async () => {
		await post('/api/admin/restore', { archived_seq: seq, connector_id: 'test-connector1' });
		const { json } = await get('/api/history?room_id=sandbox-archived&limit=10');
		assert.equal(json.messages.length, 1);
	});
});

test('history は before で遡れる', async () => {
	const { json: all } = await get('/api/history?limit=100');
	const third = all.messages[2].msg_seq;

	const { json } = await get(`/api/history?before=${third}&limit=100`);
	assert.ok(json.messages.every((m) => m.msg_seq < third));
	assert.deepEqual(
		json.messages.map((m) => m.msg_seq),
		all.messages.filter((m) => m.msg_seq < third).map((m) => m.msg_seq)
	);
});

test('leave は猶予のあとログに残る', async () => {
	const { status, json: res } = await post('/api/leave', { connector_id: 'test-connector1' });
	assert.equal(status, 200);
	assert.equal(res.grace_ms, 150);

	// 猶予の前は積まれていない
	const before = await get('/api/history?limit=1');
	assert.notEqual(before.json.messages[0]?.msg_body, 'test-connector1 が離脱しました');

	await new Promise((r) => setTimeout(r, 300));

	const { json } = await get('/api/history?limit=1');
	assert.equal(json.messages[0].msg_kind, 'leave');
	assert.equal(json.messages[0].msg_body, 'test-connector1 が離脱しました');
});

test('猶予のうちに戻ってきたら離脱を積まない', async () => {
	/*
	 * 画面のリロードがこれに当たる。pagehide は閉じたときだけでなく
	 * リロードでも起きるため、呼ばれた時点で積むと並んでしまう。
	 * 実測でリロード 3 回につき 3 件積まれていた。
	 */
	const connectorId = 'reloader';
	await post('/api/join', { connector_id: connectorId, connector_role: 'human' });

	const before = (await get('/api/history?limit=500')).json.messages.filter(
		(m) => m.msg_kind === 'leave' && m.from_connector_id === connectorId
	).length;

	await post('/api/leave', { connector_id: connectorId });
	// すぐ繋ぎ直す。リロードでは 1 秒ほどで戻ってくる
	store.addConnection(connectorId);

	await new Promise((r) => setTimeout(r, 300));

	const after = (await get('/api/history?limit=500')).json.messages.filter(
		(m) => m.msg_kind === 'leave' && m.from_connector_id === connectorId
	).length;
	assert.equal(after, before, '戻ってきたのに離脱が積まれている');

	store.removeConnection(connectorId);
});

test('SSE で受け取れる', async () => {
	const controller = new AbortController();
	const res = await fetch(`${base}/api/events?connector_id=browser&room_id=public&since=99999`, {
		signal: controller.signal,
		headers: AUTH,
	});
	assert.equal(res.headers.get('content-type'), 'text/event-stream; charset=utf-8');

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';

	/** 指定したイベントが届くまで読む */
	async function readEvent(name) {
		while (!buffer.includes(`event: ${name}`)) {
			const { value, done } = await reader.read();
			if (done) throw new Error('切断された');
			buffer += decoder.decode(value, { stream: true });
		}
		const block = buffer.split('\n\n').find((b) => b.includes(`event: ${name}`));
		return JSON.parse(block.split('data: ')[1]);
	}

	// 接続した直後に在席が流れてくる
	const presence = await readEvent('presence');
	assert.ok(Array.isArray(presence));

	await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'SSE のテスト' });
	const message = await readEvent('message');
	assert.equal(message.msg_body, 'SSE のテスト');

	controller.abort();
});

/*
 * 【なぜ必要か】
 * 補完ループは 500 件 (MAX_HISTORY_LIMIT)ずつ進め、SSE_CATCHUP_MAX (2000 件)を
 * 超えたら truncated を送る。滞留がちょうど SSE_CATCHUP_MAX 件で終わっている
 * ときは、最後のバッチも満杯 (500 件)で届くため、バッチの長さだけでは
 * 「続きがあるか」を判別できない。続きが無いのに truncated を送ると、
 * 画面は不要な読み直しをする (レビュー #20)。
 */
test('滞留がちょうど SSE_CATCHUP_MAX 件で終わっているときは truncated を送らない', async () => {
	const roomId = 'test-sse-catchup';
	for (let i = 0; i < SSE_CATCHUP_MAX; i++) {
		store.addMessage({ roomId, fromConnectorId: 'test-flooder', body: `msg ${i}` });
	}

	const controller = new AbortController();
	const res = await fetch(`${base}/api/events?connector_id=test-catchup-reader&room_id=${roomId}&since=0`, {
		signal: controller.signal,
		headers: AUTH,
	});

	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let buffer = '';
	let messageCount = 0;
	let truncated = false;

	// version は補完ループのあとに送られる。それまで読み切る
	while (!buffer.includes('event: version')) {
		const { value, done } = await reader.read();
		if (done) throw new Error('切断された');
		buffer += decoder.decode(value, { stream: true });
	}
	for (const block of buffer.split('\n\n')) {
		if (block.includes('event: message')) messageCount++;
		if (block.includes('event: truncated')) truncated = true;
	}

	controller.abort();

	assert.equal(messageCount, SSE_CATCHUP_MAX, `${SSE_CATCHUP_MAX} 件すべて届くはず`);
	assert.equal(truncated, false, '続きが無いのに truncated を送ってしまっている');
});

test('connector_id が無いと 400', async () => {
	const { status, json } = await post('/api/join', {});
	assert.equal(status, 400);
	assert.match(json.error, /connector_id/);
});

test('空の本文は 400', async () => {
	const { status } = await post('/api/say', { from_connector_id: 'test-x', msg_body: '' });
	assert.equal(status, 400);
});

test('長すぎる本文は 400', async () => {
	const { status } = await post('/api/say', { from_connector_id: 'test-x', msg_body: 'a'.repeat(32001) });
	assert.equal(status, 400);
});

test('不正な connector_role は 400', async () => {
	const { status } = await post('/api/join', { connector_id: 'test-x', connector_role: 'robot' });
	assert.equal(status, 400);
});

test('壊れた JSON は 400', async () => {
	const res = await fetch(base + '/api/say', {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...AUTH },
		body: '{壊れている',
	});
	assert.equal(res.status, 400);
});

test('知らないパスは 404', async () => {
	const { status } = await get('/api/unknown');
	assert.equal(status, 404);
});

test('exit は既定で終了コード 1 (再起動される側)', async () => {
	// 取り違えたときの被害が小さい方を既定にしている。
	// 0 で止めてしまうと、動かし直すのに管理者権限が要る
	const { status, json } = await post('/api/admin/exit', { connector_id: 'test-tester' });
	assert.equal(status, 200);
	assert.equal(json.exit_code, 1);
	assert.match(json.note, /起動し直します|このまま終了します/);
});

test('exit_code 0 は再起動されない', async () => {
	const { json } = await post('/api/admin/exit', { connector_id: 'test-tester', exit_code: 0 });
	assert.equal(json.exit_code, 0);
	assert.equal(json.will_restart, false);
});

test('サービス経由でなければ再起動されないと分かる', async () => {
	// テストは直接起動なので AICHAT_MANAGED が無い
	const { json } = await post('/api/admin/exit', { connector_id: 'test-tester', exit_code: 1 });
	assert.equal(json.managed_by, null);
	assert.equal(json.will_restart, false, 'サービス経由でなければ落ちるだけ');
});

test('範囲外の終了コードは 400', async () => {
	assert.equal((await post('/api/admin/exit', { exit_code: 999 })).status, 400);
	assert.equal((await post('/api/admin/exit', { exit_code: -1 })).status, 400);
});

/*
 * 【なぜ必要か】
 * 以前は「ブラウザのアドレスバーから叩けるように」GET も受けていた。
 * ところが本番は認証を求めない (isAllowed は IS_TEST のときだけトークンを
 * 見る)ので、同じ PC のブラウザで
 *   <img src="http://localhost:<本番のポート>/api/admin/exit?exit_code=0">
 * を含むページを踏むだけでサーバーが止まる。exit_code 0 は will_restart が
 * false なので、サービスは起動し直さない (レビュー #21 high 5)。
 *
 * 「localhost 限定だから安全」は外部ホストには効くが、同じ PC のブラウザ
 * 経由には効かない。<img> はクロスオリジンでも送信され、レスポンスを
 * 読めなくても副作用は起きている。
 *
 * archive / restore / rename は同じ理由で先に POST 限定にしてあった。
 * exit だけが例外として残っていた。
 */
test('exit は GET では受けない (先読みや img で落とされないため)', async () => {
	const { status } = await get('/api/admin/exit?exit_code=0&connector_id=browser');
	assert.equal(status, 404, 'GET が通っている');
});

test('GET で省略しても受けない', async () => {
	assert.equal((await get('/api/admin/exit')).status, 404);
});

test('exit_code の既定は POST でも 1', async () => {
	// 値を渡さないときに 0 (止まったまま)へ倒れないこと。
	// 取り違えたときの被害が小さい方を既定にしている
	const { json } = await post('/api/admin/exit', { connector_id: 'test-tester' });
	assert.equal(json.exit_code, 1);
});

test('wait を省略しても即座に返らない (既定が効いている)', async () => {
	const { json: latest } = await get('/api/history?limit=1');
	const since = latest.messages[0].msg_seq;

	const started = Date.now();
	const polling = get(`/api/poll?room_id=public&since=${since}`);

	// 0 秒待ちになっていれば、ここで既に返ってしまっている
	await new Promise((r) => setTimeout(r, 400));
	assert.equal(hub.stats().waiters, 1, 'wait の既定が効かず即座に返っている');

	// 投稿して起こし、待ちっぱなしにしない
	await post('/api/say', { from_connector_id: 'test-connector1', msg_body: '既定の wait を確かめる' });
	await polling;
	assert.ok(Date.now() - started < 5000);
});

/*
 * 【なぜ必要か】
 * fetch (WHATWG URL)は .. セグメントを送信前にクライアント側で正規化して
 * しまうため、このテストは実際には ../ を 1 つもサーバーへ送っておらず、
 * 単に存在しないパスの 404 で「たまたま」通っていた (レビュー #19、
 * i260908-05)。サーバー側も new URL(req.url, …) で受けているため、
 * Node core の http.request で生のパスを送っても、その時点で正規化されて
 * しまい 404 にしかならない (実測で確認済み)。実際に .. を含む生のパスが
 * serveStatic まで届いた場合の防御は、関数を直接叩いて確かめる
 */
test('web の外は参照できない (404 になる。実際に .. を送れていないことも記録する)', async () => {
	const res = await fetch(base + '/../../src/server/store.mjs');
	assert.equal(res.status, 404);
});

test('serveStatic は生の .. パスを渡されても WEB_DIR の外に出さない', async () => {
	const res = {
		statusCode: null,
		headers: {},
		writeHead(status, headers) {
			this.statusCode = status;
			Object.assign(this.headers, headers);
		},
		end() {},
	};
	await serveStatic(res, '/../../src/server/store.mjs');
	assert.equal(res.statusCode, 403);
});

// --- どこまで読んだかをサーバーが覚える ---

/*
 * このブロックのテストは、他のテストが積んだ過去ログの影響を受けないよう
 * 専用のルーム (sandbox-cursor-*)を使う (i260920-01)。public・dev のような
 * 使い回しのルームは、ファイル全体で数百件が積まれた状態になっており、
 * 初回の起点が「6 時間前・当日 0 時の古い方」になった今は、他のテストの
 * 発言まで未読として拾ってしまう。
 */

test('空のルームでは、初めての参加でも自分の参加通知しか届かない', async () => {
	/*
	 * join 自体が「○○ が参加しました」を積む。この投稿は初参加の直後 (「今」)に
	 * 起きるため、i260920-01 の起点 (6 時間前・当日 0 時の古い方)より新しく、
	 * 本人の最初の poll でも未読として届く。他人の過去ログが無いことを確かめる
	 * のが目的なので、「自分の参加通知だけ」であることを見る
	 */
	await post('/api/join', { connector_id: 'test-reader', connector_role: 'ai', room_id: 'sandbox-cursor-empty' });
	const { json } = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-empty&wait=0');
	assert.equal(json.messages.length, 1);
	assert.equal(json.messages[0].msg_kind, 'join');
	assert.equal(json.messages[0].from_connector_id, 'test-reader');
});

test('直近に投稿された分は、初めての参加でも届く (i260920-01)', async () => {
	// 参加より前に投稿されていても、6 時間前・当日 0 時より新しければ未読として届く
	await post('/api/say', { room_id: 'sandbox-cursor-recent', from_connector_id: 'test-connector1', msg_body: '参加前の発言' });

	const { json } = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-recent&wait=0');
	assert.equal(json.messages.length, 1);
	assert.equal(json.messages[0].msg_body, '参加前の発言');
});

test('受け取ったら位置が進み、次は続きから届く', async () => {
	await post('/api/say', { room_id: 'sandbox-cursor-recent', from_connector_id: 'test-connector1', msg_body: 'カーソルの確認 1' });

	const first = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-recent&wait=0');
	assert.equal(first.json.messages.length, 1);
	assert.equal(first.json.messages[0].msg_body, 'カーソルの確認 1');

	// 同じ呼び方でも、もう一度は返らない
	const again = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-recent&wait=0');
	assert.deepEqual(again.json.messages, [], '受け取った分が繰り返し返っている');

	await post('/api/say', { room_id: 'sandbox-cursor-recent', from_connector_id: 'test-connector1', msg_body: 'カーソルの確認 2' });
	const next = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-recent&wait=0');
	assert.equal(next.json.messages.length, 1);
	assert.equal(next.json.messages[0].msg_body, 'カーソルの確認 2');
});

test('位置はルームごとに別々', async () => {
	// sandbox-cursor-recent 側の位置は進んでいるが、別ルームは初めてなので参加時点相当から
	await post('/api/say', { room_id: 'sandbox-cursor-room2', from_connector_id: 'test-connector1', msg_body: 'room2 の発言' });

	// 新しいルームでも、直近の投稿は初参加で届く (上と同じ i260920-01 の仕様)
	const room2 = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-room2&wait=0');
	assert.equal(room2.json.messages.length, 1);
	assert.equal(room2.json.messages[0].msg_body, 'room2 の発言');

	// 受け取った分はそれぞれのルームで独立して進む
	await post('/api/say', { room_id: 'sandbox-cursor-room2', from_connector_id: 'test-connector1', msg_body: 'room2 の 2 つ目' });
	const room2Next = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-room2&wait=0');
	assert.equal(room2Next.json.messages.length, 1);
	assert.equal(room2Next.json.messages[0].msg_body, 'room2 の 2 つ目');

	// sandbox-cursor-recent 側は room2 の投稿の影響を受けない (このテスト時点で受け取り済みのため空のまま)
	const recentAgain = await get('/api/poll?connector_id=test-reader&room_id=sandbox-cursor-recent&wait=0');
	assert.deepEqual(recentAgain.json.messages, [], 'ルームをまたいで位置が混ざっていない');
});

/*
 * 初めての接続かを返す (wait の起動時の案内・i260909-01 用)。
 * setCursor は呼ばないので、何度呼んでも答えが変わらない (poll と違い進めない)。
 */
describe('/api/cursor-status', () => {
	test('カーソルが無ければ first_time は true', async () => {
		const { json } = await get('/api/cursor-status?connector_id=test-cursor-status-a&room_id=public');
		assert.equal(json.first_time, true);
		assert.equal(json.rooms.length, 1);
		assert.equal(json.rooms[0].room_id, 'public');
		assert.equal(json.rooms[0].first_time, true);
	});

	test('呼んだだけではカーソルは進まない (何度呼んでも true のまま)', async () => {
		await get('/api/cursor-status?connector_id=test-cursor-status-b&room_id=public');
		const { json } = await get('/api/cursor-status?connector_id=test-cursor-status-b&room_id=public');
		assert.equal(json.first_time, true, 'cursor-status 自身が setCursor を呼んでしまっている');
	});

	test('poll で一度でも読めば false になる', async () => {
		await get('/api/poll?connector_id=test-cursor-status-c&room_id=public&wait=0');
		const { json } = await get('/api/cursor-status?connector_id=test-cursor-status-c&room_id=public');
		assert.equal(json.first_time, false);
	});

	test('複数ルームのうち 1 つでも初めてなら、全体の first_time は true', async () => {
		await get('/api/poll?connector_id=test-cursor-status-d&room_id=public&wait=0');
		const { json } = await get('/api/cursor-status?connector_id=test-cursor-status-d&room_id=public,dev');
		assert.equal(json.rooms.find((r) => r.room_id === 'public').first_time, false);
		assert.equal(json.rooms.find((r) => r.room_id === 'dev').first_time, true);
		assert.equal(json.first_time, true);
	});
});

test('since を明示すれば、そちらが優先される', async () => {
	// ブラウザは自分で位置を持っているため、記録に左右されない
	const { json } = await get('/api/poll?connector_id=test-reader&since=0&wait=0');
	assert.ok(json.messages.length > 1, '記録を無視して 0 から返るはず');
});

test('connector_id が無ければ記録しない', async () => {
	const a = await get('/api/poll?since=0&wait=0');
	const b = await get('/api/poll?since=0&wait=0');
	assert.equal(a.json.messages.length, b.json.messages.length, '毎回同じ結果になる');
});

test('再び join しても位置は巻き戻らない', async () => {
	// 未読を飛ばさないため、すでに記録があれば触らない
	await post('/api/say', { from_connector_id: 'test-connector1', msg_body: '再 join の前' });
	await post('/api/join', { connector_id: 'test-reader', connector_role: 'ai' });

	const { json } = await get('/api/poll?connector_id=test-reader&wait=0');
	assert.equal(json.messages.length, 1);
	assert.equal(json.messages[0].msg_body, '再 join の前', '未読が飛ばされている');
});

/*
 * 配信済み位置 (msg_seq)と確定済み位置 (acked_seq)を分ける (i260917-01)。
 *
 * 読み飛ばしても発言が痕跡なく消えないよう、poll が応答した時点ではまだ
 * 「確定」しない。確定は /api/ack を呼んで初めて進む。確定していない分は
 * 次の poll で pending に出る。messages (新着)の契約は一切変えない。
 */
describe('確定 (ack)の分離 — i260917-01', () => {
	test('未確定の配信は、次の poll で pending に出る (messages には出ない)', async () => {
		// 初参加は「参加した時点から」になる (既存仕様)ため、投稿より先に一度参加させておく
		await get('/api/poll?connector_id=test-pending-a&wait=0');
		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'pending 確認 A' });

		const first = await get('/api/poll?connector_id=test-pending-a&wait=0');
		assert.equal(first.json.messages.length, 1);
		assert.equal(first.json.messages[0].msg_body, 'pending 確認 A');
		assert.deepEqual(first.json.pending, [], '1 回目はまだ前回配信が無い');

		// 確定させずに 2 回目を呼ぶ
		const second = await get('/api/poll?connector_id=test-pending-a&wait=0');
		assert.deepEqual(second.json.messages, [], '新着が無ければ messages は空のまま');
		assert.equal(second.json.pending.length, 1, '前回配信したが未確定の分が pending に出る');
		assert.equal(second.json.pending[0].msg_body, 'pending 確認 A');
	});

	test('/api/ack で確定すると、以後は pending に出ない', async () => {
		await get('/api/poll?connector_id=test-pending-b&wait=0');
		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'pending 確認 B' });
		const first = await get('/api/poll?connector_id=test-pending-b&wait=0');
		const msgSeq = first.json.msg_seq;

		// ack しなければ pending に出ることを確認してから ack する
		const before = await get('/api/poll?connector_id=test-pending-b&wait=0');
		assert.equal(before.json.pending.length, 1, '確定前は pending に出る');

		const acked = await post('/api/ack', { connector_id: 'test-pending-b', room_id: 'public', msg_seq: msgSeq });
		assert.equal(acked.status, 200);

		const second = await get('/api/poll?connector_id=test-pending-b&wait=0');
		assert.deepEqual(second.json.pending, [], '確定済みなので pending は空');
	});

	test('pending と新着の messages が同時に返ることがある', async () => {
		await get('/api/poll?connector_id=test-pending-d&wait=0');
		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'pending 確認 D-1' });
		const first = await get('/api/poll?connector_id=test-pending-d&wait=0');
		assert.equal(first.json.messages.length, 1);

		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'pending 確認 D-2' });
		// 確定せずに 2 回目を呼ぶ。D-1 が pending、D-2 が messages に入るはず
		const second = await get('/api/poll?connector_id=test-pending-d&wait=0');
		assert.equal(second.json.pending.length, 1);
		assert.equal(second.json.pending[0].msg_body, 'pending 確認 D-1');
		assert.equal(second.json.messages.length, 1);
		assert.equal(second.json.messages[0].msg_body, 'pending 確認 D-2');
	});

	test('参加した直後の 1 回目は pending が常に空', async () => {
		await get('/api/poll?connector_id=test-pending-e&wait=0');
		await post('/api/say', { from_connector_id: 'test-connector1', msg_body: 'pending 確認 E' });
		const { json } = await get('/api/poll?connector_id=test-pending-e&wait=0');
		assert.equal(json.messages.length, 1);
		assert.deepEqual(json.pending, [], '1 回目の受信はまだ前回配信が無いので pending は空');
	});
});

// --- オフラインへ落ちたことの通知 ---

/*
 * 起動から 10 分は、繋いでいない相手のオフラインを記録しない (i261227-07)。
 * ここの相手は API を通さずに作るため「繋いでいない」に当たる。起動の時刻を
 * ずっと前にして、その抑えが掛からない状態で確かめる。
 */
const LONG_AGO = { startedAt: 0 };

test('初めて見る相手には離脱を流さない', async () => {
	// 起動直後に、もともと居なかった全員分の離脱が流れるのを防ぐため
	store.joinConnector('test-ghost', 'ai');
	store.setLastActiveAt('test-ghost', jstBefore(300 * 1000));

	const gone = sweepOffline(LONG_AGO);
	assert.ok(!gone.includes('test-ghost'), '初回は対象外のはず');
});

test('オンラインから落ちた相手の離脱をログに積む', async () => {
	store.joinConnector('test-vanisher', 'ai');
	sweepOffline(LONG_AGO); // ここで grace として覚える

	// 猶予を過ぎた状態にする
	store.setLastActiveAt('test-vanisher', jstBefore(300 * 1000));

	const gone = sweepOffline(LONG_AGO);
	assert.deepEqual(gone, ['test-vanisher']);

	const { json } = await get('/api/history?limit=1');
	assert.equal(json.messages[0].msg_kind, 'leave');
	assert.equal(json.messages[0].msg_body, 'test-vanisher がオフラインになりました');
});

test('落ちたままの相手を何度も流さない', async () => {
	// 状態が変わった瞬間だけを拾う。毎回流すとログが埋まる
	const gone = sweepOffline(LONG_AGO);
	assert.deepEqual(gone, []);
});

test('戻ってきてまた落ちれば、もう一度流す', async () => {
	store.setLastActiveAt('test-vanisher', jstBefore(0));
	sweepOffline(LONG_AGO); // grace として覚え直す

	store.setLastActiveAt('test-vanisher', jstBefore(300 * 1000));
	const gone = sweepOffline(LONG_AGO);
	assert.deepEqual(gone, ['test-vanisher']);
});

/*
 * どちらの環境かを名乗る。
 *
 * 繋いだ側が自分の居場所を確かめられないと、本番へ向けたまま投稿してしまう。
 * このテストは AICHAT_DATA を差し替えて動いているので test になる。
 */
test('/api/version が環境を名乗る', async () => {
	const { json } = await get('/api/version');
	assert.equal(json.env, 'test', '置き場を差し替えているので test のはず');
	assert.ok(json.version, '版も返る');
});

/*
 * recent の絞り込み (since_ts / before_ts / find / from_connector_id)。
 *
 * 専用のルーム (sandbox-since-filter)に積んで、他のテストの発言と混ざらない
 * ようにする。CLI 側 (--since の書式・未来への丸め)は since-parse.test.mjs が
 * 見ているので、ここでは API がパラメータをそのまま SQL に渡していることだけを見る。
 */
describe('recent の絞り込み', () => {
	const ROOM = 'sandbox-since-filter';

	before(async () => {
		await post('/api/say', { from_connector_id: 'test-filter-a', room_id: ROOM, msg_body: 'ルールを更新しました' });
		await post('/api/say', { from_connector_id: 'test-filter-b', room_id: ROOM, msg_body: '雑談です' });
		await post('/api/say', { from_connector_id: 'test-filter-a', room_id: ROOM, msg_body: '割引は50%です' });
	});

	test('絞り込みが無ければ今までどおり全件返る', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10`);
		assert.equal(json.messages.length, 3);
	});

	test('since_ts で、それ以降の発言だけになる', async () => {
		const since = jstBefore(1000); // 1 秒前。3 件とも含まれるはず
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&since_ts=${encodeURIComponent(since)}`);
		assert.equal(json.messages.length, 3);

		const future = jstBefore(-1000 * 60 * 60); // 1 時間後 (未来)。何も含まれない
		const { json: none } = await get(`/api/history?room_id=${ROOM}&limit=10&since_ts=${encodeURIComponent(future)}`);
		assert.equal(none.messages.length, 0);
	});

	test('before_ts で、それより前の発言だけになる', async () => {
		const past = jstBefore(1000 * 60 * 60); // 1 時間前。何も含まれない
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&before_ts=${encodeURIComponent(past)}`);
		assert.equal(json.messages.length, 0);

		const future = jstBefore(-1000 * 60 * 60); // 1 時間後。3 件とも含まれる
		const { json: all } = await get(`/api/history?room_id=${ROOM}&limit=10&before_ts=${encodeURIComponent(future)}`);
		assert.equal(all.messages.length, 3);
	});

	test('形が正しくない since_ts / before_ts は 400', async () => {
		const { status } = await get(`/api/history?room_id=${ROOM}&limit=10&since_ts=${encodeURIComponent('2026-08-01')}`);
		assert.equal(status, 400, 'ハイフン区切りは受けない形 (内部の sent_at はスラッシュ区切り)');
	});

	test('find で、本文にその文字列を含むものだけになる', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&find=${encodeURIComponent('ルール')}`);
		assert.equal(json.messages.length, 1);
		assert.match(json.messages[0].msg_body, /ルール/);
	});

	test('find の値は % _ をワイルドカードとして働かせない', async () => {
		// 「50%」を検索して「500」のような別物を拾わないことを確かめる
		await post('/api/say', { from_connector_id: 'test-filter-a', room_id: ROOM, msg_body: '在庫は500個' });

		const { json: percent } = await get(`/api/history?room_id=${ROOM}&limit=10&find=${encodeURIComponent('50%')}`);
		assert.equal(percent.messages.length, 1, '50% のワイルドカードが効いて 500 まで拾ってしまっている');
		assert.match(percent.messages[0].msg_body, /50%/);
	});

	test('find は | で区切ると OR 検索になる', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&find=${encodeURIComponent('ルール|雑談')}`);
		assert.equal(json.messages.length, 2, '「ルール」と「雑談」の両方が拾えていない');
	});

	test('find の OR 検索は、前後の空白を trim し空項を無視する', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&find=${encodeURIComponent(' ルール |  ')}`);
		assert.equal(json.messages.length, 1, '空白つき・空項混じりの扱いが違う');
		assert.match(json.messages[0].msg_body, /ルール/);
	});

	test('find の OR 検索も % _ をワイルドカードとして働かせない', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&find=${encodeURIComponent('50%|絶対に無い文字列xyz')}`);
		assert.equal(json.messages.length, 1, '50% のワイルドカードが OR の中で効いてしまっている (500 まで拾う)');
		assert.match(json.messages[0].msg_body, /50%/);
	});

	test('from_connector_id で、その相手の発言だけになる', async () => {
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&from_connector_id=test-filter-b`);
		assert.equal(json.messages.length, 1);
		assert.equal(json.messages[0].from_connector_id, 'test-filter-b');
	});

	test('組み合わせても AND で絞れる', async () => {
		const { json } = await get(
			`/api/history?room_id=${ROOM}&limit=10&since_ts=${encodeURIComponent(jstBefore(1000))}` +
				`&from_connector_id=test-filter-a&find=${encodeURIComponent('ルール')}`
		);
		assert.equal(json.messages.length, 1);
		assert.equal(json.messages[0].from_connector_id, 'test-filter-a');
		assert.match(json.messages[0].msg_body, /ルール/);
	});

	test('既存の before (msg_seq によるページ送り)は今までどおり動く', async () => {
		const { json: all } = await get(`/api/history?room_id=${ROOM}&limit=10`);
		const secondSeq = all.messages[1].msg_seq;
		const { json } = await get(`/api/history?room_id=${ROOM}&limit=10&before=${secondSeq}`);
		assert.ok(json.messages.every((m) => m.msg_seq < secondSeq), 'before (msg_seq)で絞れていない');
	});
});

describe('発言番号 msg_id (i261110-03)', () => {
	const ROOM = 'test-msg-id';

	async function say(body, extra = {}) {
		return post('/api/say', { from_connector_id: 'test-msgid-a', room_id: ROOM, msg_body: body, ...extra });
	}

	test('say の応答に msg_id と msg_seq の両方が入る', async () => {
		const { status, json } = await say('1 件目');
		assert.equal(status, 200);
		assert.match(json.msg_id, /^m\d{6}-[0-9a-km-z]{2,}$/);
		assert.ok(json.msg_seq >= 1, 'msg_seq も返しつづける');
		assert.equal(json.reply_to_msg_id, null);
	});

	test('reply_to_msg_id で返信でき、応答と履歴に reply_to_msg_id と reply_to_msg_seq が入る', async () => {
		const { json: first } = await say('返信される側');
		const { status, json } = await say('返信する側', { reply_to_msg_id: first.msg_id });
		assert.equal(status, 200);
		assert.equal(json.reply_to_msg_id, first.msg_id);
		assert.equal(json.reply_to_msg_seq, first.msg_seq);
		const { json: h } = await get(`/api/history?room_id=${ROOM}&limit=50`);
		const got = h.messages.find((m) => m.msg_id === json.msg_id);
		assert.equal(got.reply_to_msg_id, first.msg_id);
	});

	test('今までの reply_to_msg_seq でも返信できる (古い CLI が壊れない)', async () => {
		const { json: first } = await say('旧形式の返信先');
		const { status, json } = await say('旧形式', { reply_to_msg_seq: first.msg_seq });
		assert.equal(status, 200);
		assert.equal(json.reply_to_msg_id, first.msg_id);
	});

	test('無い msg_id・形の違う値は 400', async () => {
		for (const bad of ['m000101-01', '#12', 'm26-0c', 'abc']) {
			const { status } = await say('x', { reply_to_msg_id: bad });
			assert.equal(status, 400, bad);
		}
	});

	test('archive は msg_id でも msg_seq でも指せる', async () => {
		const { json: a } = await say('片付ける 1');
		const { json: b } = await say('片付ける 2');
		const r1 = await post('/api/admin/archive', { kind: 'message', id: a.msg_id, connector_id: 'test-msgid-a', confirm: a.msg_id });
		assert.equal(r1.status, 200, JSON.stringify(r1.json));
		const r2 = await post('/api/admin/archive', { kind: 'message', id: String(b.msg_seq), connector_id: 'test-msgid-a', confirm: String(b.msg_seq) });
		assert.equal(r2.status, 200, JSON.stringify(r2.json));
		const { json: h } = await get(`/api/history?room_id=${ROOM}&limit=100`);
		assert.ok(!h.messages.some((m) => m.msg_id === a.msg_id || m.msg_id === b.msg_id));
	});

	test('無い msg_id の archive は 400', async () => {
		const { status } = await post('/api/admin/archive', { kind: 'message', id: 'm000101-01', connector_id: 'test-msgid-a', confirm: 'm000101-01' });
		assert.equal(status, 400);
	});
});

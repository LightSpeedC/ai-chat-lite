import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';

/**
 * store.mjs は読み込んだ時点で DB を開くため、その前にテスト用の DB を指定し、
 * 前回の実行結果を消しておく。何度実行しても同じ結果になるようにするため。
 * node --test はテストファイルごとに別プロセスで動くので、ここでの
 * 環境変数の変更は他のテストに影響しない。
 */
const here = dirname(fileURLToPath(import.meta.url));
const TEST_DATA = join(here, '..', 'tmp', '_data', 'unit-store');

// 版を当ててから store を読み込む (store.mjs は形を作らない)
await prepareTestDb(TEST_DATA);

const store = await import('../src/server/store.mjs');

// --- 準備。以降のテストはこの状態を検証する ---
store.joinConnector('test-connector1', 'ai');
store.joinConnector('test-human', 'human');

const m1 = store.addMessage({ roomId: 'public', fromConnectorId: 'test-connector1', body: '1 件目' });
const m2 = store.addMessage({ roomId: 'public', fromConnectorId: 'test-human', body: '2 件目' });
const m3 = store.addMessage({ roomId: 'public', fromConnectorId: 'test-connector1', toConnectorId: 'test-human', body: '3 件目 (名指し)' });
const other = store.addMessage({ roomId: 'test-other', fromConnectorId: 'test-connector1', body: '別ルーム' });

test('参加登録すると connectors に行ができる', () => {
	assert.equal(store.listConnectors().length, 2);
	assert.equal(store.getConnector('test-connector1').connector_role, 'ai');
	assert.equal(store.getConnector('test-human').connector_role, 'human');
});

test('接続数の初期値は 0', () => {
	assert.equal(store.getConnector('test-connector1').active_connection_count, 0);
});

test('msg_seq は 1 から始まる連番', () => {
	assert.deepEqual([m1.msg_seq, m2.msg_seq, m3.msg_seq], [1, 2, 3]);
});

test('省略した項目に既定が入る', () => {
	assert.equal(m1.room_id, 'public');
	assert.equal(m1.msg_kind, 'say');
	assert.equal(m1.to_connector_id, null, '宛先なしは NULL');
});

test('名指しの宛先が入る', () => {
	assert.equal(m3.to_connector_id, 'test-human');
});

test('連番はルームを跨ぐ', () => {
	// ルームごとの連番にすると AUTOINCREMENT が使えなくなるため、通し番号にしている
	assert.equal(other.msg_seq, 4);
});

test('取得はルームで絞られる', () => {
	assert.equal(store.getSince('public', 0).length, 3);
	assert.equal(store.getSince('test-other', 0).length, 1);
});

test('現在位置はルームごとに求まる', () => {
	assert.equal(store.getMaxSeq('public'), 3);
	assert.equal(store.getMaxSeq('test-other'), 4);
	assert.equal(store.getMaxSeq('empty-room'), 0, '1 件も無ければ 0');
});

test('since より新しいものを古い順で返す', () => {
	assert.deepEqual(store.getSince('public', 1).map((r) => r.msg_seq), [2, 3]);
});

test('直近 N 件を古い順で返す (画面の初期表示)', () => {
	assert.deepEqual(store.getLatest('public', 2).map((r) => r.msg_seq), [2, 3]);
});

test('before より古いものを古い順で返す (遡り)', () => {
	assert.deepEqual(store.getBefore('public', 3, 10).map((r) => r.msg_seq), [1, 2]);
});

test('入退室も同じログに積まれる', () => {
	store.addMessage({ roomId: 'public', fromConnectorId: 'test-connector1', kind: 'join', body: 'test-connector1 が参加しました' });
	const latest = store.getSince('public', 3);
	assert.equal(latest.length, 1);
	assert.equal(latest[0].msg_kind, 'join');
});

test('接続数は増減し、0 を下回らない', () => {
	store.addConnection('test-connector1');
	store.addConnection('test-connector1');
	assert.equal(store.getConnector('test-connector1').active_connection_count, 2, '同じ ID の複数接続を数える');

	store.removeConnection('test-connector1');
	assert.equal(store.getConnector('test-connector1').active_connection_count, 1);

	store.removeConnection('test-connector1');
	store.removeConnection('test-connector1');
	assert.equal(store.getConnector('test-connector1').active_connection_count, 0, '余分に減らしても負にならない');
});

test('join を経ずに投稿しても connectors ができる', () => {
	store.touchConnector('test-connector3');
	assert.equal(store.getConnector('test-connector3').connector_role, 'ai', '不明なときは ai として扱う');
});

test('touchConnector は first_joined_at を変えない', () => {
	const before = store.getConnector('test-connector1').first_joined_at;
	store.touchConnector('test-connector1');
	assert.equal(store.getConnector('test-connector1').first_joined_at, before);
});

test('sent_at は 23 文字の JST', () => {
	assert.match(m1.sent_at, /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/);
});

test('msg_seq の順序と sent_at の順序が一致する', () => {
	// この一致があるため sent_at のインデックスを持たずに済んでいる
	const rows = store.getSince('public', 0);
	for (let i = 1; i < rows.length; i++) {
		assert.ok(rows[i - 1].sent_at <= rows[i].sent_at, `${rows[i - 1].sent_at} > ${rows[i].sent_at}`);
	}
});

test('不正な msg_kind を DB が弾く', () => {
	assert.throws(() => store.addMessage({ roomId: 'public', fromConnectorId: 'test-x', kind: 'shout', body: 'a' }));
});

test('空の本文を弾く', () => {
	assert.throws(() => store.addMessage({ roomId: 'public', fromConnectorId: 'test-x', body: '' }));
});

test('本文の上限は 32000 文字', () => {
	const ok = store.addMessage({ roomId: 'public', fromConnectorId: 'test-connector1', body: 'a'.repeat(32000) });
	assert.equal(ok.msg_body.length, 32000, 'ちょうどは通る');
	assert.throws(() => store.addMessage({ roomId: 'public', fromConnectorId: 'test-x', body: 'a'.repeat(32001) }));
});

test('不正な connector_role を弾く', () => {
	assert.throws(() => store.joinConnector('test-x', 'robot'));
});

test('64 文字を超える ID を弾く', () => {
	assert.throws(() => store.joinConnector('test-a'.repeat(65), 'ai'));
	assert.throws(() => store.addMessage({ roomId: 'a'.repeat(65), fromConnectorId: 'test-x', body: 'a' }));
});

test('WAL モードで開いている', () => {
	// 読み手と書き手が同時に動けるようにするため
	assert.equal(store.getJournalMode(), 'wal');
});

/*
 * 【なぜ必要か】(i261007-02、共通ルール「常駐プロセスでは、WAL の大きさに上限を決める」)
 * サーバは DB を開いたまま常駐する。開いたままの読み取りがあると -wal の統合が進まず、
 * いったん大きくなった -wal はそのままの大きさで残る。開くときに統合のあとに残す
 * 上限を決め、日次の掃除で 0 に縮める。
 */
test('WAL の統合のあとに残す大きさに上限 (64 MB) を決めている', () => {
	assert.equal(store.getJournalSizeLimit(), 64 * 1024 * 1024);
});

test('WAL の掃除は -wal を 0 に縮め、成功を返す', () => {
	store.addMessage({ roomId: 'public', fromConnectorId: 'test-wal', body: 'WAL に書く' });
	const r = store.truncateWal();
	assert.equal(r.ok, true, `掃除が失敗した: ${JSON.stringify(r)}`);
	assert.equal(store.walSize(), 0);
});

test('WAL の掃除は、読み取りが開いたままなら失敗を返し、例外は投げない', () => {
	const reader = store.openReaderForTest();
	try {
		reader.exec('BEGIN');
		reader.prepare('SELECT count(*) FROM messages').get();
		store.addMessage({ roomId: 'public', fromConnectorId: 'test-wal', body: '読み取り中に書く' });
		const r = store.truncateWal();
		assert.equal(r.ok, false, '読み取りが開いているのに成功と読んでいる');
	} finally {
		reader.exec('ROLLBACK');
		reader.close();
	}
});

// --- 発言番号 msg_id (i261110-03) ---

test('addMessage は msg_id (m{yymmdd}-nn) を付け、日ごとに 1 から連番になる', async () => {
	const { makeMsgId, dayOfSentAt } = await import('../src/server/msg-id.mjs');
	const count = {};
	for (const m of [m1, m2, m3, other]) {
		const day = dayOfSentAt(m.sent_at);
		count[day] = (count[day] ?? 0) + 1;
		assert.equal(m.msg_id, makeMsgId(day, count[day]), `msg_seq ${m.msg_seq}`);
	}
});

test('行を消しても msg_id は重ならない (台帳は増える一方)', () => {
	const a = store.addMessage({ roomId: 'public', fromConnectorId: 'test-ledger', body: '台帳 1' });
	const reader = store.openReaderForTest();
	try {
		reader.prepare('DELETE FROM messages WHERE msg_seq = ?').run(a.msg_seq);
	} finally {
		reader.close();
	}
	const b = store.addMessage({ roomId: 'public', fromConnectorId: 'test-ledger', body: '台帳 2' });
	assert.notEqual(b.msg_id, a.msg_id, '消した行の番号が使い回された');
	assert.ok(b.msg_id > a.msg_id, '番号が戻った');
});

test('返信は reply_to_msg_id を返す (追加時も取得時も)', () => {
	const r = store.addMessage({ roomId: 'public', fromConnectorId: 'test-human', body: '返信', replyToMsgSeq: m1.msg_seq });
	assert.equal(r.reply_to_msg_seq, m1.msg_seq);
	assert.equal(r.reply_to_msg_id, m1.msg_id);
	const got = store.getSince('public', r.msg_seq - 1).find((x) => x.msg_seq === r.msg_seq);
	assert.equal(got.reply_to_msg_id, m1.msg_id);
	assert.equal(got.msg_id, r.msg_id);
	const plain = store.getSince('public', 0).find((x) => x.msg_seq === m2.msg_seq);
	assert.equal(plain.reply_to_msg_id, null);
});

test('resolveMessageRef: msg_id と msg_seq のどちらでも msg_seq にする', () => {
	assert.equal(store.resolveMessageRef(m2.msg_id), m2.msg_seq);
	assert.equal(store.resolveMessageRef(String(m2.msg_seq)), m2.msg_seq);
	assert.equal(store.resolveMessageRef(m2.msg_seq), m2.msg_seq);
	assert.equal(store.resolveMessageRef('m000101-01'), null, '無い msg_id');
	assert.equal(store.resolveMessageRef('#2'), null, '#付きは受けない (呼ぶ側が落とす)');
	assert.equal(store.resolveMessageRef('abc'), null);
});

/*
 * 最後の出入りの記録 (i261227-07)。待受けが繋ぎ直すたびに引くので、答えを覚えておく。
 * 覚えが古いまま残ると、戻りの記録が漏れるか、張り直すたびに積まれる。書き換わる
 * 道 (追加・片付け・戻し・改名)のそれぞれで、覚えた後に変えても正しく返ることを見る。
 */
test('getLastMove は、最後の出入りの種類を返す。覚えた後に変わっても古い答えを返さない', () => {
	const id = 'test-mover';
	const last = (who = id) => store.getLastMove('public', who);
	const add = (kind, who = id, roomId = 'public') =>
		store.addMessage({ roomId, fromConnectorId: who, kind, body: kind });

	assert.equal(last(), null, '記録が無い');
	add('say');
	assert.equal(last(), null, '発言は出入りではない');
	add('join');
	assert.equal(last(), 'join');
	add('leave', id, 'test-other');
	assert.equal(last(), 'join', '別のルームの記録が混ざった');
	const left = add('leave');
	add('say');
	assert.equal(last(), 'leave');

	// 片付けた記録は数えない。戻せば数える
	const { archived_seq: seq } = store.archive({
		kind: 'message', id: String(left.msg_seq), byConnectorId: id, description: '片付け',
	});
	assert.equal(last(), 'join', '片付けた記録を返した');
	store.restore(seq);
	assert.equal(last(), 'leave', '戻した記録を返さない');

	// 付け替えると、記録も新しい ID に付く
	assert.equal(last('test-mover2'), null);
	store.joinConnector(id, 'ai');
	store.renameConnector(id, 'test-mover2');
	assert.equal(last('test-mover2'), 'leave');
	assert.equal(last(), null, '古い ID に残った');
});

test('検索がインデックスを使う', () => {
	// (room_id, msg_seq) でレンジスキャンできていること。テーブル全体を舐めていない
	const plan = store.explainSince();
	assert.match(plan, /USING INDEX messages_ix_room_id_msg_seq/, plan);
});

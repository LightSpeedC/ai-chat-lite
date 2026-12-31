/*
 * 作業中の扱いと、戻りの記録 (i261227-07 の段 1)。
 *
 * 【なぜ必要か】
 * 待受けは、発言を 1 回受け取ると終わる作りである。AI が読んで対応している間は接続が
 * 無く、90 秒を過ぎると「オフラインになりました」と記録されていた。動いている AI を
 * 居ないと読み違える。発言を受け取った後と、発言した後の 10 分は作業中とみなす。
 *
 * 【時刻の進め方】
 * 10 分を待たずに済むよう、「今」を引数で渡す。印は本物の時刻で付くので、
 * 今より先の時刻を渡せば、そのぶん経った後の判定になる。
 */
import './helpers/no-proxy-env.mjs';
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const TEST_DATA = join(here, '..', 'tmp', '_data', 'unit-presence-activity');
const CLIENT = join(here, '..', 'src', 'client', 'chat.mjs');

process.env.AICHAT_NO_EXIT = '1';
process.env.AICHAT_LEAVE_GRACE_MS = '100';
await prepareTestDb(TEST_DATA);

const { startServers, stopServers, sweepOffline } = await import('../src/server/server.mjs');
const presence = await import('../src/server/presence.mjs');
const store = await import('../src/server/store.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');
const { jstBefore } = await import('../src/server/time.mjs');

const SEC = 1000;
const MIN = 60 * SEC;
const REASON = /最後の受け取りか発言から 10 分、待受けに戻っていません/;

let servers;
let base;

before(async () => {
	servers = await startServers(0, ['127.0.0.1']);
	base = `http://127.0.0.1:${servers[0].address().port}`;
});

after(async () => {
	await stopServers(servers);
});

const AUTH = { 'X-AiChat-Access-Token': TEST_ACCESS_TOKEN };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(path, body) {
	const res = await fetch(base + path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...AUTH },
		body: JSON.stringify(body),
	});
	const json = await res.json();
	assert.equal(res.status, 200, `${path}: ${JSON.stringify(json)}`);
	return json;
}

async function get(path) {
	const res = await fetch(base + path, { headers: AUTH });
	const json = await res.json();
	assert.equal(res.status, 200, `${path}: ${JSON.stringify(json)}`);
	return json;
}

const say = (id, body = 'テストの発言', room = 'public') =>
	post('/api/say', { from_connector_id: id, room_id: room, msg_body: body });

/** 待受けを 1 回。CLI の既定と同じく、出入りでは起こさない */
const poll = (id, wait, room = 'public') =>
	get(`/api/poll?connector_id=${id}&room_id=${room}&wait=${wait}&exclude=join,leave`);

/** 切れる待受け。stop() で急に切る */
async function openPoll(id, room = 'public') {
	const controller = new AbortController();
	const done = fetch(`${base}/api/poll?connector_id=${id}&room_id=${room}&wait=60&exclude=join,leave`, {
		headers: AUTH,
		signal: controller.signal,
	}).then((r) => r.json(), () => null);
	await until(() => store.getConnector(id)?.active_connection_count > 0, `${id} が繋がらない`);
	return {
		done,
		async stop() {
			controller.abort();
			await done;
			await until(() => store.getConnector(id).active_connection_count === 0, `${id} の接続が外れない`);
		},
	};
}

/** 画面の接続 (SSE)。stop() で閉じる */
async function openEvents(id) {
	const controller = new AbortController();
	const res = await fetch(`${base}/api/events?connector_id=${id}&room_id=public&since=${store.getMaxSeq('public')}`, {
		headers: AUTH,
		signal: controller.signal,
	});
	const drain = (async () => {
		try {
			for await (const chunk of res.body) void chunk;
		} catch {
			/* 閉じたときの例外は要らない */
		}
	})();
	await until(() => store.getConnector(id)?.active_connection_count > 0, `${id} が繋がらない`);
	return async () => {
		controller.abort();
		await drain;
		await until(() => store.getConnector(id).active_connection_count === 0, `${id} の接続が外れない`);
	};
}

/** 条件が揃うまで待つ。ほかの試験と並べて流すと遅れるので、上限は長めの 10 秒にする */
async function until(check, message) {
	for (let i = 0; i < 1000; i++) {
		if (check()) return;
		await sleep(10);
	}
	assert.fail(message);
}

/** その ID が public に残した出入りの記録。古い順 */
const moves = (id) =>
	store
		.getAllMessages()
		.filter((m) => m.room_id === 'public' && m.from_connector_id === id && (m.msg_kind === 'join' || m.msg_kind === 'leave'));
const leaves = (id) => moves(id).filter((m) => m.msg_kind === 'leave');
const returns = (id) => moves(id).filter((m) => m.msg_kind === 'join' && m.msg_body.includes('接続が戻りました'));

/** いまから ms 後の見回り。起動から十分に経った後とみなす */
const sweepAt = (ms, options = {}) => sweepOffline({ now: Date.now() + ms, startedAt: 0, ...options });
/** いまから ms 後の在席 */
const at = (id, ms) => presence.getPresence(id, { now: Date.now() + ms });

/** 発言を受け取って待受けが終わった状態にする */
async function receive(id) {
	await poll(id, 0);
	const waiting = await openPoll(id);
	await say('test-speaker', `${id} への発言`);
	const result = await waiting.done;
	assert.ok(result.messages.length >= 1, '前提: 発言を受け取って終わる');
	await until(() => store.getConnector(id).active_connection_count === 0, '前提: 接続が無い');
}

/** オフラインと記録された状態にする */
async function goOffline(id) {
	await post('/api/join', { connector_id: id, connector_role: 'ai' });
	sweepAt(0);
	store.setLastActiveAt(id, jstBefore(120 * SEC));
	sweepAt(0);
	assert.equal(leaves(id).length, 1, '前提: オフラインの記録が 1 件');
}

describe('発言を受け取って待受けが終わった AI', () => {
	test('報告の再現: 張り直しに 90 秒より長くかかっても、「オフラインになりました」と記録しない', async () => {
		// 2026-12-27 の記録では、159 秒と 199 秒かかった 2 つだけが記録されていた
		const id = 'test-reported';
		await receive(id);
		sweepAt(0);
		store.setLastActiveAt(id, jstBefore(159 * SEC));
		sweepAt(0);
		assert.deepEqual(leaves(id).map((m) => m.msg_body), []);
	});

	test('90 秒を過ぎても作業中で、オフラインの記録が出ない', async () => {
		const id = 'test-received';
		await receive(id);
		sweepAt(0);

		const p = at(id, 5 * MIN);
		// 値は足さず grace のまま。古い CLI は知らない status を正しく出せない
		assert.equal(p.status, 'grace');
		assert.equal(p.activity, 'working');
		assert.equal(p.status_label, '作業中');
		assert.equal(p.online, true);
		assert.equal(p.connected, false, '接続は無い');

		sweepAt(120 * SEC);
		sweepAt(9 * MIN);
		assert.equal(leaves(id).length, 0, '作業しているだけなのにオフラインと記録した');
	});

	test('10 分を過ぎたら、理由を添えてオフラインと 1 回だけ記録する', async () => {
		const id = 'test-received-gone';
		await receive(id);
		sweepAt(0);

		sweepAt(10 * MIN + 5 * SEC);
		assert.equal(leaves(id).length, 1);
		assert.match(leaves(id)[0].msg_body, /^test-received-gone がオフラインになりました/);
		assert.match(leaves(id)[0].msg_body, REASON);

		sweepAt(11 * MIN);
		sweepAt(12 * MIN);
		assert.equal(leaves(id).length, 1, '同じことを何度も記録した');
	});

	test('作業中の長さは引数で変えられ、理由の分数も合う', async () => {
		const id = 'test-received-short';
		await receive(id);
		sweepAt(0);

		sweepAt(4 * MIN, { workingMs: 3 * MIN });
		assert.equal(leaves(id).length, 1);
		assert.match(leaves(id)[0].msg_body, /発言から 3 分、/);
	});

	test('繋ぎ直すと待受け中に戻り、作業中の印も消える', async () => {
		const id = 'test-received-back';
		await receive(id);
		assert.equal(at(id, 0).activity, 'working', '前提: 作業中');

		const waiting = await openPoll(id);
		assert.equal(at(id, 0).activity, 'waiting');
		assert.equal(at(id, 0).status, 'online');
		assert.equal(at(id, 0).status_label, '接続中', '接続中の語は変えない');

		await waiting.stop();
		assert.equal(at(id, 30 * SEC).activity, 'lost', '印が残り、急に切れたのに作業中に見える');
	});
});

describe('発言を受け取らずに切れた AI は、90 秒でオフラインになる', () => {
	/** 90 秒の猶予のあと、理由を添えずに 1 回だけ記録されること */
	function assertGoneIn90(id) {
		assert.equal(at(id, 30 * SEC).activity, 'lost');
		assert.equal(at(id, 30 * SEC).status_label, '一時切断');
		assert.equal(at(id, 120 * SEC).activity, 'offline');
		sweepAt(0);
		sweepAt(60 * SEC);
		assert.equal(leaves(id).length, 0, '猶予の内に記録した');
		sweepAt(120 * SEC);
		assert.deepEqual(leaves(id).map((m) => m.msg_body), [`${id} がオフラインになりました`]);
	}

	test('新着なしで終わった', async () => {
		const id = 'test-no-news';
		await poll(id, 0);
		const { messages } = await poll(id, 1);
		assert.equal(messages.length, 0, '前提: 新着が無い');
		assertGoneIn90(id);
	});

	test('待っている途中で急に切れた', async () => {
		const id = 'test-cut';
		await poll(id, 0);
		await (await openPoll(id)).stop();
		assertGoneIn90(id);
	});

	test('待受け中に発言し、その後に急に切れた', async () => {
		// 待っている間の発言で印を付けると、急に切れても 10 分間は作業中に見える。
		// 同じルームに書くと自分の待受けが起きるので、別のルームへ書く
		const id = 'test-say-then-cut';
		await poll(id, 0);
		const waiting = await openPoll(id);
		await say(id, '待ちながらの発言', 'sandbox-elsewhere');
		await waiting.stop();
		assertGoneIn90(id);
	});

	test('前回分 (pending) だけが返った', async () => {
		// 前回分だけでは待受けが終わらない。作業を始めた印にはならない
		const id = 'test-pending-only';
		await poll(id, 0);
		await say('test-speaker', '前回分になる発言');
		await poll(id, 0);
		const again = await poll(id, 1);
		assert.equal(again.messages.length, 0, '前提: 新着は無い');
		assert.equal(again.pending.length, 1, '前提: 前回分はある');
		assertGoneIn90(id);
	});
});

describe('待受けを張っていない AI が発言したとき (決定 72-A)', () => {
	test('発言から 10 分は作業中になり、過ぎたら理由を添えて記録する', async () => {
		const id = 'test-say-only';
		await say(id);
		sweepAt(0);
		assert.equal(at(id, 9 * MIN).activity, 'working');

		sweepAt(9 * MIN);
		assert.equal(leaves(id).length, 0);
		sweepAt(10 * MIN + 5 * SEC);
		assert.equal(leaves(id).length, 1);
		assert.match(leaves(id)[0].msg_body, REASON);
	});

	test('もう一度発言すると延びる', async () => {
		const id = 'test-say-again';
		await say(id);
		// 9 分前に発言したことにする
		presence.markWorking(id, Date.now() - 9 * MIN);
		assert.equal(at(id, 2 * MIN).activity, 'offline', '前提: このままなら 2 分後には切れる');

		await say(id, 'もう一度');
		assert.equal(at(id, 9 * MIN).activity, 'working');
	});

	test('人間の発言では作業中にしない', async () => {
		// 画面の人間は、開いている間ずっと繋がっている。閉じた後まで作業中に見せない
		const id = 'test-human-say';
		await post('/api/join', { connector_id: id, connector_role: 'human' });
		await say(id);
		assert.equal(at(id, 0).activity, 'lost');
	});
});

describe('戻りの記録', () => {
	test('「オフラインの記録 → 発言 → 待受け」の順で、1 回だけ記録する', async () => {
		/*
		 * AI はふつう、発言してから待受けを張る。発言した時点でオフラインではなくなるので、
		 * 「いまオフラインか」を条件にすると、この順で漏れる。
		 */
		const id = 'test-return';
		await goOffline(id);

		await say(id, '戻りました');
		assert.equal(returns(id).length, 0, '発言だけでは記録しない');

		await poll(id, 1);
		assert.equal(returns(id).length, 1);
		assert.equal(returns(id)[0].msg_body, `${id} の接続が戻りました`);
		assert.equal(returns(id)[0].room_id, 'public');

		await poll(id, 1);
		assert.equal(returns(id).length, 1, '張り直すたびに記録した');
	});

	test('別のルームだけを待つときも、public に記録する', async () => {
		const id = 'test-return-room';
		await goOffline(id);
		await poll(id, 1, 'sandbox-elsewhere');
		assert.equal(returns(id).length, 1);
	});

	test('オフラインの記録が無ければ出さない', async () => {
		const joined = 'test-return-none';
		await post('/api/join', { connector_id: joined, connector_role: 'ai' });
		await poll(joined, 1);
		assert.equal(returns(joined).length, 0);

		// 出入りの記録が 1 件も無い相手も同じ
		const fresh = 'test-return-fresh';
		await poll(fresh, 1);
		assert.equal(moves(fresh).length, 0);
	});

	test('画面の繋ぎ直しでも、1 回だけ記録する', async () => {
		const id = 'test-return-browser';
		await goOffline(id);

		await (await openEvents(id))();
		await (await openEvents(id))();
		assert.equal(returns(id).length, 1);
	});

	test('自分から離脱した後に繋いでも記録する', async () => {
		const id = 'test-return-leave';
		await post('/api/join', { connector_id: id, connector_role: 'ai' });
		await post('/api/leave', { connector_id: id });
		await until(() => leaves(id).length === 1, '離脱が記録されない');

		await poll(id, 1);
		assert.equal(returns(id).length, 1);
	});

	test('戻りの記録で、ほかの AI の既定の待受けは起きない。次の poll の前回分で届く', async () => {
		const id = 'test-return-quiet';
		const listener = 'test-listener';
		await goOffline(id);
		await poll(listener, 0);
		const waiting = await openPoll(listener);

		await poll(id, 1);
		assert.equal(returns(id).length, 1, '前提: 戻りを記録した');
		await sleep(100);
		assert.equal(store.getConnector(listener).active_connection_count, 1, '戻りの記録で待受けが終わった');

		await say('test-speaker', '起こす');
		const woke = await waiting.done;
		assert.deepEqual(woke.messages.map((m) => m.msg_body), ['起こす']);

		const next = await poll(listener, 0);
		assert.ok(
			next.pending.some((m) => m.msg_seq === returns(id)[0].msg_seq),
			'起こさなかった行が、前回分にも出ない'
		);
	});
});

describe('待たない poll (wait=0)', () => {
	test('間を空けて繰り返しても、戻りの記録が増えない', async () => {
		const id = 'test-peek';
		await goOffline(id);
		// 今日の分を読み終え、受け取った印を消す。残すと 10 分は作業中になり、
		// 一度もオフラインに落ちないまま「増えない」が通る
		await poll(id, 0);
		presence.clearWorking(id);
		for (let i = 0; i < 3; i++) {
			await poll(id, 0);
			sweepAt(0);
			sweepAt(120 * SEC); // 次に見に来るまで 90 秒より長く空く
		}
		assert.equal(leaves(id).length, 4, '前提: 毎回オフラインに落ちている (初めの 1 件と 3 回分)');
		assert.equal(returns(id).length, 0);
	});

	test('作業中の印を消さない', async () => {
		const id = 'test-peek-working';
		await say(id);
		await poll(id, 0);
		const { messages } = await poll(id, 0);
		assert.equal(messages.length, 0, '前提: 2 回目は新着が無い');
		assert.equal(at(id, 5 * MIN).activity, 'working');
	});
});

describe('作業中の印の後始末', () => {
	test('離脱すると消える', async () => {
		const id = 'test-mark-leave';
		await say(id);
		assert.equal(at(id, 5 * MIN).activity, 'working', '前提: 作業中');
		await post('/api/leave', { connector_id: id });
		assert.equal(at(id, 5 * MIN).activity, 'offline');
	});

	test('片付けると消える。戻しても作業中にならない', async () => {
		const id = 'test-mark-archive';
		await say(id);
		assert.equal(at(id, 5 * MIN).activity, 'working', '前提: 作業中');
		const { archived_seq: seq } = await post('/api/admin/archive', {
			kind: 'connector', id, confirm: id, connector_id: 'test-speaker',
		});
		await post('/api/admin/restore', { archived_seq: seq, connector_id: 'test-speaker' });
		assert.equal(at(id, 5 * MIN).activity, 'offline');
	});

	test('作業中の相手も改名でき、印は新しい ID に移る', async () => {
		// 改名は、接続が無い相手にだけできる。作業中は接続が無いので、今までどおりできる
		const from = 'test-mark-old';
		const to = 'test-mark-new';
		await say(from);
		await post('/api/admin/rename', { from, to, confirm: from, connector_id: 'test-speaker' });
		assert.equal(at(to, 5 * MIN).activity, 'working');

		// 古い名前には残さない。残すと、同じ名前を使い直した相手が作業中に見える
		store.joinConnector(from, 'ai');
		assert.equal(at(from, 5 * MIN).activity, 'offline');
	});

	test('2 つの ID をまとめるときは、新しい時刻を残す', async () => {
		for (const [suffix, fromAgo, toAgo] of [['a', 1, 8], ['b', 8, 1]]) {
			const from = `test-merge-old-${suffix}`;
			const to = `test-merge-new-${suffix}`;
			await say(from);
			await say(to);
			presence.markWorking(from, Date.now() - fromAgo * MIN);
			presence.markWorking(to, Date.now() - toAgo * MIN);
			await post('/api/admin/rename', { from, to, confirm: from, connector_id: 'test-speaker', merge: true });
			assert.equal(at(to, 5 * MIN).activity, 'working', `${suffix}: 古い時刻が残った`);
		}
	});
});

describe('起動した直後', () => {
	/*
	 * 作業中の印はメモリにしか無い。起動し直すと消えるので、作業していただけの相手が
	 * 90 秒後に「オフラインになりました」と記録される。反映そのものが誤った記録を作る。
	 */
	const justStarted = (ms) => sweepOffline({ now: Date.now() + ms, startedAt: Date.now() });

	test('一度も繋いでいない相手のオフラインは、10 分間は記録しない', () => {
		const id = 'test-boot-absent';
		store.joinConnector(id, 'ai'); // API を通さない＝起動の前から居た相手
		justStarted(0);
		store.setLastActiveAt(id, jstBefore(120 * SEC));
		justStarted(0);
		assert.equal(leaves(id).length, 0);

		justStarted(11 * MIN);
		assert.equal(leaves(id).length, 0, '抑えた分を、あとから記録した');
	});

	test('起動後に待受け・画面・参加・発言のどれかをした相手は、今までどおり記録する', async () => {
		const byPoll = 'test-boot-poll';
		const byEvents = 'test-boot-events';
		const byJoin = 'test-boot-join';
		const bySay = 'test-boot-say';
		await poll(byPoll, 0); // 今日の分を読み終える。残すと、受け取って作業中になる
		await poll(byPoll, 1);
		await (await openEvents(byEvents))();
		await post('/api/join', { connector_id: byJoin, connector_role: 'ai' });
		await say(bySay);

		justStarted(0);
		justStarted(120 * SEC);
		for (const id of [byPoll, byEvents, byJoin]) assert.equal(leaves(id).length, 1, id);
		assert.equal(leaves(bySay).length, 0, '発言した相手は、まだ作業中');

		// 印の期限 (発言から 10 分) が、起動から 10 分より先に来た場合
		sweepOffline({ now: Date.now() + 9 * MIN, startedAt: Date.now(), workingMs: 8 * MIN });
		assert.equal(leaves(bySay).length, 1);
	});

	/*
	 * 本番の見回りは引数を渡さない。上の試験はどれも起動の時刻を渡しているので、
	 * 既定値が壊れても気づけない。ここだけは渡さずに確かめる。
	 */
	test('起動の時刻を渡さない見回り (本番と同じ呼び方)でも、抑えが効く', async () => {
		const absent = 'test-boot-default-absent';
		const joined = 'test-boot-default-joined';
		store.joinConnector(absent, 'ai');
		await post('/api/join', { connector_id: joined, connector_role: 'ai' });

		sweepOffline();
		sweepOffline({ now: Date.now() + 120 * SEC });
		assert.equal(leaves(absent).length, 0, '繋いでいない相手を記録した');
		assert.equal(leaves(joined).length, 1, '繋いだ相手を記録していない');
	});

	test('起動の時刻は、受け付けを始めた時刻にする (メンテナンスが長引いた後も抑えが効く)', async () => {
		// メンテナンス中は、プロセスが起きてから受け付けを始めるまでに時間が空く。
		// プロセスの起動から数えると、10 分を超えたところで抑えが切れる
		const HOUR = 60 * MIN;
		const realNow = Date.now;
		await stopServers(servers);
		Date.now = () => realNow() + HOUR;
		try {
			servers = await startServers(0, ['127.0.0.1']);
		} finally {
			Date.now = realNow;
		}
		base = `http://127.0.0.1:${servers[0].address().port}`;

		const id = 'test-boot-late';
		store.joinConnector(id, 'ai');
		store.setLastActiveAt(id, jstBefore(-HOUR));
		sweepOffline({ now: Date.now() + HOUR });
		sweepOffline({ now: Date.now() + HOUR + 120 * SEC });
		assert.equal(leaves(id).length, 0, '受け付けを始めた直後なのに記録した');
	});

	// この下では startedAt を渡す。見回りを始めた時刻が 1 時間先のまま残り、渡さないと抑えが効き続けて「記録しない」の試験が空回りで通る

	test('改名しても、繋いだことは引き継ぐ', async () => {
		const from = 'test-boot-old';
		const to = 'test-boot-new';
		await post('/api/join', { connector_id: from, connector_role: 'ai' });
		await post('/api/admin/rename', { from, to, confirm: from, connector_id: 'test-speaker' });
		justStarted(0);
		justStarted(120 * SEC);
		assert.equal(leaves(to).length, 1);
	});
});

describe('履歴から出入りの行を除く', () => {
	const ROOM = 'sandbox-moves';
	const kinds = (json) => [...new Set(json.messages.map((m) => m.msg_kind))];
	let olderSeq;

	before(() => {
		const add = (kind, body) => store.addMessage({ roomId: ROOM, fromConnectorId: 'test-mover', kind, body });
		olderSeq = add('say', '古い発言').msg_seq;
		for (let i = 0; i < 60; i++) add(i % 2 ? 'leave' : 'join', '出入り');
		add('say', '新しい発言');
		for (let i = 0; i < 60; i++) add(i % 2 ? 'leave' : 'join', '出入り');
		add('archive', '片付けの知らせ');
		for (let i = 0; i < 60; i++) add(i % 2 ? 'leave' : 'join', '出入り');
	});

	test('直近の 50 件が出入りの行だけでも、発言が返る', async () => {
		const plain = await get(`/api/history?room_id=${ROOM}&limit=50`);
		assert.deepEqual(kinds(plain).sort(), ['join', 'leave'], '前提: 直近の 50 件は出入りだけ');

		const { messages } = await get(`/api/history?room_id=${ROOM}&limit=50&exclude=join,leave`);
		assert.deepEqual(messages.map((m) => m.msg_body), ['古い発言', '新しい発言', '片付けの知らせ']);
	});

	test('遡るときも除ける', async () => {
		const { messages: latest } = await get(`/api/history?room_id=${ROOM}&limit=1&exclude=join,leave`);
		assert.deepEqual(latest.map((m) => m.msg_body), ['片付けの知らせ']);

		const { messages } = await get(
			`/api/history?room_id=${ROOM}&limit=1&exclude=join,leave&before=${latest[0].msg_seq}`
		);
		assert.deepEqual(messages.map((m) => m.msg_body), ['新しい発言']);

		const { messages: first } = await get(
			`/api/history?room_id=${ROOM}&limit=50&exclude=join,leave&before=${olderSeq}`
		);
		assert.deepEqual(first, [], '一番古い発言より前は空');
	});

	test('ほかの絞り込みと組み合わせられる', async () => {
		const { messages } = await get(
			`/api/history?room_id=${ROOM}&limit=50&exclude=join,leave,archive&find=${encodeURIComponent('新しい|出入り|片付け')}`
		);
		assert.deepEqual(messages.map((m) => m.msg_body), ['新しい発言']);
	});

	test('知らない種類は 400。渡さなければ今までどおり', async () => {
		const res = await fetch(`${base}/api/history?room_id=${ROOM}&exclude=nosuch`, { headers: AUTH });
		assert.equal(res.status, 400);

		const { messages } = await get(`/api/history?room_id=${ROOM}&limit=10`);
		assert.equal(messages.length, 10);
	});

	test('画面が使う道 (historyPath) で、発言が出る', async () => {
		const web = await import('../src/web/js/stale.js');
		const { messages } = await get(web.historyPath(ROOM, { limit: 50 }));
		assert.deepEqual(
			messages.filter((m) => !web.isStaleSystem(m)).map((m) => m.msg_body),
			['古い発言', '新しい発言', '片付けの知らせ']
		);
		const { messages: past } = await get(web.historyPath(ROOM, { limit: 50, before: messages.at(-1).msg_seq }));
		assert.deepEqual(past.map((m) => m.msg_body), ['古い発言', '新しい発言']);
	});
});

test('今の CLI の who が、作業中の相手を崩れずに表示する', async () => {
	// CLI は変えない。知らない status を渡さないので、印も桁も今までどおり出る
	const id = 'test-who-working';
	await say(id);
	const { stdout } = await promisify(execFile)(process.execPath, [
		CLIENT, 'who', '--url', base, '--access-token', TEST_ACCESS_TOKEN,
	]);
	const line = stdout.split(/\r?\n/).find((l) => l.includes(`${id} `));
	assert.match(line ?? '', /^ {2}◐ test-who-working +作業中 +ai +最終 \d{4}\/\d{2}\/\d{2} /);
	assert.doesNotMatch(stdout, /undefined/);
});

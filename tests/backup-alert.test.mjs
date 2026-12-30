import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';

/*
 * 控えの見張りを、サーバと本物の DB につないで確かめる (i261227-02)。
 * 判定と時刻の試験は backup-watch.test.mjs にある。時計と一覧だけを差し替える。
 */
const here = dirname(fileURLToPath(import.meta.url));
await prepareTestDb(join(here, '..', 'tmp', '_data', 'unit-backup-alert'));

const { startServers, stopServers, setBackupWatch, sweepOffline } = await import('../src/server/server.mjs');
const { connectBackupWatch, startBackupWatch } = await import('../src/server/backup-alert.mjs');
const store = await import('../src/server/store.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');

const HOUR = 3600 * 1000;
const AUTH = { 'X-AiChat-Access-Token': TEST_ACCESS_TOKEN };
const quiet = { info() {}, warn() {}, error() {} };
const EMPTY = { status: 'missing', files: [] };

let servers;
let base;

before(async () => {
	servers = await startServers(0, ['127.0.0.1']);
	base = `http://127.0.0.1:${servers[0].address().port}`;
});
after(() => stopServers(servers));
afterEach(() => setBackupWatch(null));

/**
 * 毎時の控えが 4 時間前で止まった見張り。2 時間動かしたことにする。
 *
 * 24 時間より古くすると、夕方以降に流したとき、dialog を待たずに public へ出てしまう。
 */
function deadWatch() {
	const digits = new Date(Date.now() - 4 * HOUR + 9 * HOUR).toISOString().replace(/\D/g, '');
	const hourly = { status: 'ok', files: [{ name: `chat-${digits.slice(0, 8)}-${digits.slice(8, 14)}.db.zip`, size: 1 }] };
	// 実際の時刻で終わるように、前へずらした時計から始める
	let shift = -2 * HOUR;
	const watch = connectBackupWatch({
		readBackups: () => ({ hourly, daily: EMPTY, weekly: EMPTY, monthly: EMPTY }),
		now: () => Date.now() + shift,
		log: quiet,
	});
	setBackupWatch(watch);
	for (; shift < 0; shift += HOUR / 12) watch.check();
	shift = 0;
	watch.check();
	return watch;
}

const shown = () => fetch(`${base}/api/backup-alert-shown`, {
	method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: '{}',
});
const alerts = () => store.getLatest('public', 500).filter((m) => m.msg_kind === 'notice');
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

/** SSE を開き、最初に届いたぶんを返す */
async function firstEvents(query = 'room_id=public') {
	const abort = new AbortController();
	// 届かなければ、いつまでも待たずに落とす
	const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]);
	const res = await fetch(`${base}/api/events?${query}`, { headers: AUTH, signal });
	const reader = res.body.getReader();
	const decoder = new TextDecoder();
	let text = '';
	const read = async (until) => {
		while (!text.includes(until)) {
			const { value, done } = await reader.read();
			if (done) break;
			text += decoder.decode(value, { stream: true });
		}
		return text;
	};
	return { read, close: () => abort.abort() };
}
const backupEvents = (text) =>
	[...text.matchAll(/event: backup\ndata: (.+)\n/g)].map((m) => JSON.parse(m[1]));

test('見張っていないときは、知らせが来ても 200 で何もしない', async () => {
	const res = await shown();
	assert.equal(res.status, 200);
	await settle();
	assert.equal(alerts().length, 0);
});

test('見張っていないときは、SSE に backup を流さない', async () => {
	const sse = await firstEvents();
	assert.deepEqual(backupEvents(await sse.read('event: presence')), []);
	sse.close();
});

test('繋いだときに、いまの控えの状態が届く。どのルームでも届く', async () => {
	deadWatch();
	const sse = await firstEvents('room_id=other-room');
	const [state] = backupEvents(await sse.read('event: presence'));
	sse.close();
	assert.equal(state.alert, true);
	assert.deepEqual(state.items.map((i) => [i.kind, i.reason]), [['hourly', 'old']]);
});

test('繋いでいる間に状態が変わったら、その場で届く', async () => {
	setBackupWatch({ state: () => ({ date: '2026/12/27', alert: false, items: [] }), noteShown() {}, stop() {} });
	const sse = await firstEvents();
	await sse.read('event: presence');
	deadWatch();
	const text = await sse.read('"reason":"old"');
	sse.close();
	assert.equal(backupEvents(text).at(-1).alert, true);
});

test('発言・参加・待受けだけでは、public へ出ない', async () => {
	deadWatch();
	const post = (path, body) => fetch(base + path, {
		method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify(body),
	});
	await post('/api/join', { connector_id: 'human1', connector_role: 'human' });
	await post('/api/say', { from_connector_id: 'human1', msg_body: 'こんにちは' });
	await fetch(`${base}/api/poll?connector_id=human1&room_id=public&wait=0`, { headers: AUTH });
	await settle();
	assert.equal(alerts().length, 0);
});

// 引用した発言が多くても、notice だけを数える
test('文面を引用した発言が 51 件あっても、その日の分は 1 回だけ出る', async () => {
	for (let i = 0; i < 51; i++) {
		store.addMessage({ roomId: 'public', fromConnectorId: 'ai-chat-lite', body: `【控えの警告】の引用 ${i}` });
	}
	deadWatch();
	await shown();
	await settle();
	assert.equal(alerts().length, 1);
	assert.equal(alerts()[0].from_connector_id, 'ai-chat-lite');

	for (let i = 0; i < 51; i++) {
		store.addMessage({ roomId: 'public', fromConnectorId: 'ai-chat-lite', body: `【控えの警告】の引用 ${i}` });
	}
	// 見張りを作り直す (再起動の代わり)。DB の記録を見て、2 回目は出さない
	deadWatch();
	await shown();
	await settle();
	assert.equal(alerts().length, 1);
});

// touchConnector を呼ぶと、90 秒後に「オフラインになりました」が積まれる
test('警告を出しても、ai-chat-lite が参加者として動いたことにならない', async () => {
	if (alerts().length === 0) {
		deadWatch();
		await shown();
		await settle();
	}
	assert.equal(alerts().length, 1, '警告が出ていないと、確かめたことにならない');
	assert.equal(store.getConnector('ai-chat-lite') ?? null, null);
	assert.deepEqual(sweepOffline({ now: Date.now() + HOUR }).filter((id) => id === 'ai-chat-lite'), []);
});

test('試験の置き場では見張らず、理由をログに書く', () => {
	const lines = [];
	const watch = startBackupWatch({ managed: 'winsw', log: { ...quiet, info: (line) => lines.push(line) } });
	assert.equal(watch, null);
	assert.match(lines.join('\n'), /見張りません.*置き場/);
});

test('サーバを止めると、見張りも止まる', async () => {
	let stopped = 0;
	setBackupWatch({ state: () => null, noteShown() {}, stop: () => { stopped++; } });
	const extra = await startServers(0, ['127.0.0.1']);
	await stopServers(extra);
	assert.equal(stopped, 1);
});

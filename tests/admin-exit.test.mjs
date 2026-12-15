import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';
import { installTestAdmin, LOCAL_VALUE } from './helpers/admin.mjs';

/* shutdown・restart と管理者トークンの口 (i261124-02) */

const here = dirname(fileURLToPath(import.meta.url));
const DATA = join(here, '..', 'tmp', '_data', 'unit-admin-exit');
process.env.AICHAT_NO_EXIT = '1';
await prepareTestDb(DATA);

const { startServers, stopServers } = await import('../src/server/server.mjs');
const { TEST_ACCESS_TOKEN, DATA_DIR } = await import('../src/server/config.mjs');
const { setAdminTokens, createFailLimiter } = await import('../src/server/admin-tokens.mjs');
// 置き場が試験用に切り替わっていることを確かめる (本番を指していたら、ここで止める)
assert.equal(DATA_DIR, DATA, '試験が本番の置き場を指している');

let servers;
let port;
let admin;
let remoteValue;
let plainValue;

before(async () => {
	// 失敗 3 回で遮断する (既定の 5 回より短くして、試験を速くする)
	admin = await installTestAdmin(join(DATA, 'admin'),{ max: 3, windowMs: 60_000, banMs: 300_000 });
	remoteValue = admin.tokens.issue('remote-ops', { remote: true });
	plainValue = admin.tokens.issue('plain-ops', { remote: false });
	servers = await startServers(0, ['127.0.0.1']);
	port = servers[0].address().port;
});

after(async () => {
	await stopServers(servers);
});

/** 別の PC からに見せる印 (中継のヘッダ)。試験は同じ PC から送るので、これで見分けさせる */
const AS_REMOTE = { 'X-Forwarded-For': '192.0.2.10' };

function send(path, { token, extra = {}, body = {}, method = 'POST' } = {}) {
	return new Promise((resolve, reject) => {
		const headers = {
			'Content-Type': 'application/json',
			'X-AiChat-Access-Token': TEST_ACCESS_TOKEN,
			...(token === undefined ? {} : { 'X-AiChat-Admin-Token': token }),
			...extra,
		};
		const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
			let text = '';
			res.on('data', (c) => (text += c));
			res.on('end', () => resolve({ status: res.statusCode, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }));
		});
		req.on('error', reject);
		req.end(JSON.stringify(body));
	});
}

const exit = (opts) => send('/api/admin/exit', { ...opts, body: { connector_id: 'test-admin', exit_code: 0, ...(opts?.body ?? {}) } });

test('同じ PC: 正しい local の値は通る', async () => {
	assert.equal((await exit({ token: LOCAL_VALUE })).status, 200);
});

test('同じ PC: トークン無し・違う値は 403 で、止まらない', async () => {
	const none = await exit({});
	assert.equal(none.status, 403);
	assert.match(none.json.error, /管理者トークン/);
	assert.doesNotMatch(none.json.error, /別の PC から/);
	assert.equal((await exit({ token: 'wrong' })).status, 403);
});

test('同じ PC: 別の PC から使えない印のトークンも、同じ PC なら通る', async () => {
	assert.equal((await exit({ token: plainValue })).status, 200);
});

test('別の PC: 別の PC から使える印のトークンだけが通る', async () => {
	assert.equal((await exit({ token: remoteValue, extra: AS_REMOTE })).status, 200);
	const plain = await exit({ token: plainValue, extra: AS_REMOTE });
	assert.equal(plain.status, 403);
	assert.match(plain.json.error, /別の PC からは使えません/);
	assert.equal((await exit({ token: LOCAL_VALUE, extra: AS_REMOTE })).status, 403, 'local が別の PC から通った');
	admin.tokens.revoke('remote-ops');
	assert.equal((await exit({ token: remoteValue, extra: AS_REMOTE })).status, 403, '取り消したのに通る');
});

test('別の PC: 失敗が続いたら、正しい値も 429 で断る。同じ PC は断らない', async () => {
	// 試験は接続元がすべて同じなので、前の試験の失敗を持ち込まない
	setAdminTokens(admin.tokens, createFailLimiter({ max: 3, windowMs: 60_000, banMs: 300_000 }));
	const fresh = admin.tokens.issue('remote-2', { remote: true });
	const from = { 'X-Forwarded-For': '192.0.2.77' };
	for (let i = 0; i < 3; i++) assert.equal((await exit({ token: 'wrong', extra: from })).status, 403);
	// 遮断中は、正しい値も断る
	const blocked = await exit({ token: fresh, extra: from });
	assert.equal(blocked.status, 429, '遮断中なのに正しい値が通った');
	// 試験は全部 127.0.0.1 から送るので、数える単位 (接続元) は同じ PC。遮断の対象外であることを見る
	for (let i = 0; i < 10; i++) assert.equal((await exit({ token: 'wrong' })).status, 403, '同じ PC を 429 にした');
	assert.equal((await exit({ token: LOCAL_VALUE })).status, 200, '同じ PC の復旧の口が塞がった');
	// 次の試験に遮断を持ち越さない (試験は接続元がすべて同じ)
	setAdminTokens(admin.tokens, createFailLimiter({ max: 3, windowMs: 60_000, banMs: 300_000 }));
});

test('発行・一覧・取り消し: 値は発行のときだけ返る', async () => {
	const made = await send('/api/admin/tokens', { token: LOCAL_VALUE, body: { action: 'new', name: 'ci', remote: true } });
	assert.equal(made.status, 200);
	assert.match(made.json.value, /^[0-9a-f-]{36}$/);
	assert.equal(made.json.remote, true);

	const list = await send('/api/admin/tokens', { token: LOCAL_VALUE, body: { action: 'list' } });
	assert.equal(list.status, 200);
	assert.ok(list.json.tokens.some((t) => t.name === 'ci' && t.remote === true));
	assert.ok(!list.text.includes(made.json.value), '一覧に値が出た');

	// 発行した値で、別の PC から exit が通る
	assert.equal((await exit({ token: made.json.value, extra: AS_REMOTE })).status, 200);

	const revoked = await send('/api/admin/tokens', { token: LOCAL_VALUE, body: { action: 'revoke', name: 'ci' } });
	assert.equal(revoked.status, 200);
	assert.equal((await exit({ token: made.json.value, extra: AS_REMOTE })).status, 403);
});

test('発行の誤り: 同じ名前・local・形の違う名前・知らない名前', async () => {
	const t = (body) => send('/api/admin/tokens', { token: LOCAL_VALUE, body });
	assert.equal((await t({ action: 'new', name: 'dup' })).status, 200);
	assert.equal((await t({ action: 'new', name: 'dup' })).status, 400);
	assert.equal((await t({ action: 'new', name: 'local' })).status, 400);
	assert.equal((await t({ action: 'new', name: 'a b' })).status, 400);
	assert.equal((await t({ action: 'revoke', name: 'local' })).status, 400, 'local を取り消せた');
	assert.equal((await t({ action: 'revoke', name: 'nobody' })).status, 404);
	assert.equal((await t({ action: 'unknown' })).status, 400);
});

test('発行の口: トークン無しは 403、query や cookie では受けない、Origin が違えば 403', async () => {
	assert.equal((await send('/api/admin/tokens', { body: { action: 'list' } })).status, 403);
	assert.equal((await send(`/api/admin/tokens?x-aichat-admin-token=${LOCAL_VALUE}`, { body: { action: 'list' } })).status, 403);
	assert.equal((await send('/api/admin/tokens', { extra: { Cookie: `x-aichat-admin-token=${LOCAL_VALUE}` }, body: { action: 'list' } })).status, 403);
	const origin = await send('/api/admin/tokens', { token: LOCAL_VALUE, extra: { Origin: 'http://evil.example' }, body: { action: 'list' } });
	assert.equal(origin.status, 403, '別のページからの操作が通った');
});

test('GET では受けない', async () => {
	assert.equal((await send('/api/admin/tokens', { token: LOCAL_VALUE, method: 'GET' })).status, 404);
});

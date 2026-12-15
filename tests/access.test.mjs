import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { prepareTestDb } from './helpers/prepare-db.mjs';
import { installTestAdmin } from './helpers/admin.mjs';

/* 別の PC に開くための守り (i261215-01) */

const here = dirname(fileURLToPath(import.meta.url));
process.env.AICHAT_NO_EXIT = '1';
process.env.AICHAT_ALLOWED_HOSTS = 'chat.example.com, Other.example.org:8787';
await prepareTestDb(join(here, '..', 'tmp', '_data', 'unit-access'));

const { isLocalRequest, isAllowedHost, checkBrowserRequest } = await import('../src/server/access.mjs');
const { startServers, stopServers } = await import('../src/server/server.mjs');
const { createMaintenanceHandler } = await import('../src/server/maintenance-handler.mjs');
const { startListening, closeListening } = await import('../src/server/listen.mjs');
const { TEST_ACCESS_TOKEN } = await import('../src/server/config.mjs');

let servers;
let port;

before(async () => {
	servers = await startServers(0, ['127.0.0.1']);
	port = servers[0].address().port;
});

after(async () => {
	await stopServers(servers);
});

/** fetch は Host を差し替えられないので http.request を使う */
function send(method, path, headers = {}, body = '', toPort = port) {
	return new Promise((resolve, reject) => {
		const req = request(
			{ host: '127.0.0.1', port: toPort, method, path, headers: { 'X-AiChat-Access-Token': TEST_ACCESS_TOKEN, ...headers } },
			(res) => {
				res.resume();
				res.on('end', () => resolve(res.statusCode));
			}
		);
		req.on('error', reject);
		req.end(body);
	});
}

/** http.request は「//」を直してしまうことがあるので、生のソケットで送る */
function rawStatus(toPort, target) {
	return new Promise((resolve, reject) => {
		const socket = connect(toPort, '127.0.0.1', () => {
			socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`);
		});
		let text = '';
		socket.on('data', (d) => (text += d));
		socket.on('end', () => resolve(Number(text.split(' ')[1])));
		socket.on('error', reject);
	});
}

const fake = (remoteAddress, headers = {}) => ({ socket: { remoteAddress }, headers });

test('自分の PC と見なすのは loopback だけ', () => {
	for (const a of ['127.0.0.1', '127.0.0.2', '::1', '::ffff:127.0.0.1']) {
		assert.equal(isLocalRequest(fake(a)), true, a);
	}
	for (const a of ['192.0.2.10', '::ffff:192.0.2.10', undefined]) {
		assert.equal(isLocalRequest(fake(a)), false, String(a));
	}
});

test('中継を通った要求は、自分の PC と見なさない', () => {
	assert.equal(isLocalRequest(fake('127.0.0.1', { 'x-forwarded-for': '192.0.2.10' })), false);
	assert.equal(isLocalRequest(fake('::1', { forwarded: 'for=192.0.2.10' })), false);
	assert.equal(isLocalRequest(fake('127.0.0.1', { 'x-real-ip': '192.0.2.10' })), false);
});

test('通す Host', () => {
	const ok = (h) => isAllowedHost(h, ['chat.example.com'], 'My-PC');
	for (const h of ['localhost:8787', '192.0.2.10:8787', '[::1]:8787', 'vm-host:8787', 'printer.local', 'my-pc', 'Chat.Example.com:443', undefined]) {
		assert.equal(ok(h), true, String(h));
	}
	for (const h of ['evil.example.net:8787', 'chat.example.com.evil.example.net']) {
		assert.equal(ok(h), false, h);
	}
});

test('Origin は Host と同じか、足した名前だけ', () => {
	const run = (headers) => checkBrowserRequest({ method: 'POST', headers: { 'content-type': 'application/json', ...headers } });
	assert.equal(run({ host: 'localhost:8787', origin: 'http://localhost:8787' }), null);
	assert.equal(run({ host: 'localhost:8787' }), null);
	assert.equal(run({ host: 'localhost:8787', origin: 'https://chat.example.com' }), null);
	assert.equal(run({ host: 'localhost:8787', origin: 'http://localhost:3000' }).status, 403);
	assert.equal(run({ host: 'localhost:8787', origin: 'null' }).status, 403);
});

test('知らない Host は、画面も API も断る', async () => {
	assert.equal(await send('GET', '/api/rooms', { Host: 'evil.example.net' }), 403);
	assert.equal(await send('GET', '/', { Host: 'evil.example.net' }), 403);
	assert.equal(await send('GET', '/api/rooms', { Host: 'vm-host:8787' }), 200);
	assert.equal(await send('GET', '/api/rooms', { Host: 'other.example.org' }), 200);
});

test('POST は JSON だけを受ける', async () => {
	const body = JSON.stringify({ connector_id: 'test-access', exit_code: 0 });
	assert.equal(await send('POST', '/api/admin/exit', { 'Content-Type': 'text/plain' }, body), 415);
	assert.equal(await send('POST', '/api/admin/exit', {}, body), 415);
});

test('中継を通った shutdown は、別の PC から使えるトークンが無ければ断り、ほかの操作は通す', async () => {
	// 管理者トークンを入れて、「トークンが無いから」でなく「別の PC だから」断ることを見る (i261124-02)
	const admin = await installTestAdmin(join(here, '..', 'tmp', '_data', 'unit-access', 'admin'));
	const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.10' };
	const body = JSON.stringify({ connector_id: 'test-access', exit_code: 0 });
	assert.equal(await send('POST', '/api/admin/exit', headers, body), 403);
	assert.equal(await send('POST', '/api/admin/exit', { ...headers, ...admin.headers }, body), 403, 'local が別の PC から通った');
	assert.equal(await send('POST', '/api/join', headers, JSON.stringify({ connector_id: 'test-access', connector_role: 'ai' })), 200);
});

test('読めない URL は 400 で、サーバーは生き続ける', async () => {
	assert.equal(await rawStatus(port, '//'), 400);
	assert.equal(await send('GET', '/api/rooms'), 200);
});

test('メンテナンス中も、読めない URL で落ちない', async () => {
	const list = await startListening(createMaintenanceHandler(), 0, ['127.0.0.1']);
	try {
		assert.equal(await rawStatus(list[0].address().port, '//'), 400);
	} finally {
		await closeListening(list);
	}
});

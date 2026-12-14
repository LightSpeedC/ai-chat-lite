import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';

import { startListening, closeListening } from '../src/server/listen.mjs';

/** 空いているポートを 1 つ取る */
const freePort = () =>
	new Promise((resolve) => {
		const probe = createServer();
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => resolve(port));
		});
	});

const ok = (req, res) => res.end('ok');

// 本番の組 (i261215-01)。PC 名は IPv6 にも解決されるため、両方で受ける
test(':: と 0.0.0.0 の組で、IPv4 と IPv6 の両方から繋がる', async () => {
	const port = await freePort();
	const servers = await startListening(ok, port, ['::', '0.0.0.0']);
	try {
		for (const host of ['127.0.0.1', '[::1]']) {
			const res = await fetch(`http://${host}:${port}/`);
			assert.equal(await res.text(), 'ok', host);
		}
		assert.equal(servers[0].address().address, '::');
	} finally {
		await closeListening(servers);
	}
});

test(':: は IPv6 専用で、IPv4 は受けない', async () => {
	const port = await freePort();
	const servers = await startListening(ok, port, ['::']);
	try {
		await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
	} finally {
		await closeListening(servers);
	}
});

test('同じ組で二重に起動すると EADDRINUSE で失敗する', async () => {
	const port = await freePort();
	const servers = await startListening(ok, port, ['::', '0.0.0.0']);
	try {
		await assert.rejects(startListening(ok, port, ['::', '0.0.0.0']), { code: 'EADDRINUSE' });
	} finally {
		await closeListening(servers);
	}
});

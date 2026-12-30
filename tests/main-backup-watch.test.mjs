import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { copyRoot, removeRoot, startCopied } from './helpers/copied-root.mjs';

/*
 * main.mjs が、控えの見張りをつないでいることを、起動して確かめる (i261227-02)。
 * 本番のときだけの動きなので、プロジェクトの写しから起動する。
 */
let root;
let server;

before(() => { root = copyRoot(); });
afterEach(() => server?.stop());
after(() => removeRoot(root));

const version = async () => (await fetch(`${server.base}/api/version`)).status;

test('サービスとして起動すると、見張りを始める', async () => {
	server = await startCopied(root, { env: { AICHAT_MANAGED: 'winsw' } });
	await server.waitFor(/控えの見張り: 始めました/);
	assert.equal(await version(), 200);
});

test('試験の置き場では、見張らない理由をログに書く', async () => {
	server = await startCopied(root, { env: { AICHAT_DATA: join(root, 'tmp', '_data') } });
	await server.waitFor(/控えの見張り: 見張りません \(サービスとして動いていないため\)/);
	assert.equal(await version(), 200);
});

// 落とすと、WinSW が 10 秒おきに起動し直し、全プロジェクトの待受けが切れ続ける
test('見張りを読み込めなくても、サーバは答え続ける', async () => {
	writeFileSync(join(root, 'src', 'server', 'backup-alert.mjs'), 'throw new Error("わざと壊した");\n');
	server = await startCopied(root, { env: { AICHAT_MANAGED: 'winsw' } });
	await server.waitFor(/控えの見張りを始められません: わざと壊した/);
	assert.equal(await version(), 200);
});

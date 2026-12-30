/*
 * 控えの警告の画面の試験 (backup-alert.spec.ts) のためのサーバ。
 *
 * 試験用のサーバは控えを見張らないので、見張りを差し替えて立てる。空きポートと
 * tmp/ の下の置き場だけを使い、本番の DB・_backup/・8787 には触れない。
 *
 * 標準入力の 1 行を、次の控えの状態 (JSON) として画面へ配る。null なら見張りを外す
 * (古いサーバの代わり)。画面が「dialog を出した」と知らせるたびに、shown を 1 行書く。
 * 標準入力が閉じたら終わる。
 */
import { rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { prepareTestDb } from '../../../tests/helpers/prepare-db.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const dataDir = join(root, 'tmp', '_data', `ui-backup-alert-${process.pid}`);
await prepareTestDb(dataDir);

const { startServers, setBackupWatch } = await import('../../../src/server/server.mjs');
const { publishBackup } = await import('../../../src/server/hub.mjs');
const { closeDb } = await import('../../../src/server/store.mjs');
const { TEST_ACCESS_TOKEN } = await import('../../../src/server/config.mjs');

const servers = await startServers(0, ['127.0.0.1']);
const say = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
say({ url: `http://127.0.0.1:${servers[0].address().port}/?access_token=${TEST_ACCESS_TOKEN}` });

for await (const line of createInterface({ input: process.stdin })) {
	const state = JSON.parse(line);
	setBackupWatch(state && { state: () => state, noteShown: () => say('shown'), stop() {} });
	if (state) publishBackup(state);
	say('ok');
}
closeDb();
rmSync(dataDir, { recursive: true, force: true });
process.exit(0);

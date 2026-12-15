import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 試験用の管理者トークンの表を作って、サーバーに差し込む (i261124-02)。
 *
 * 置き場は試験ごとの tmp 配下。本番の _secrets には触らない。
 *
 * サーバーのモジュールは、関数の中で動的に読み込む。静的に import すると、
 * prepareTestDb が AICHAT_DATA を立てる前に config.mjs が読まれ、置き場が本番に確定してしまう。
 * 使うのは prepareTestDb のあと。
 */
export const LOCAL_VALUE = 'test-admin-local-value';

export async function installTestAdmin(dir, limiterOptions) {
	const { createAdminTokens, setAdminTokens, createFailLimiter } = await import('../../src/server/admin-tokens.mjs');
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	const tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	tokens.ensureLocal(LOCAL_VALUE);
	setAdminTokens(tokens, createFailLimiter(limiterOptions));
	return { tokens, headers: { 'X-AiChat-Admin-Token': LOCAL_VALUE } };
}

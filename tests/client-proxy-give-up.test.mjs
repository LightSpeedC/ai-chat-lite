/*
 * プロキシの先に繋がらず、諦めるまで粘るときの、CLI の動き (i261227-0a)。
 *
 * 何を守るかと、分け方は client-proxy.test.mjs の頭に書いてある。
 */
import './helpers/no-proxy-env.mjs';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { EXIT_UNREACHABLE } from '../src/client/options.mjs';
import {
	USERINFO, SLOW_LIMIT_MS, CLIS, withFastRead, json, html, BROKEN, SILENT, asServer, withRelay, runCli, WHO, SAY, onlyAt, useDataDir,
} from './helpers/proxy-relay.mjs';

useDataDir();

/**
 * 諦めるまで粘る試験。Rust 版は本当に 60 秒待つので、数を絞る。
 * 503・504・途中で切れたときの Rust 版は、Rust の中の試験
 * (src/cli-rs/src/client/proxy_tests.rs)が待たずに見る。
 */
function giveUpGroup(cli) {
	describe(`${cli.name}: 諦めるまで粘るとき`, { skip: cli.skip, concurrency: 8 }, () => {
		const giveUp = async (answer, env = {}) =>
			withRelay(answer, async (relay) => {
				const got = await runCli(cli, WHO, { http_proxy: relay.url, ...env }, { limitMs: SLOW_LIMIT_MS });
				assert.equal(got.code, EXIT_UNREACHABLE, got.out);
				return { ...got, count: relay.raws.length };
			});

		for (const status of cli.isNode ? ['502 Bad Gateway', '503 Service Unavailable', '504 Gateway Timeout'] : ['502 Bad Gateway']) {
			test(`${status} は「プロキシが相手に繋げません」で、メンテナンス中と言わない`, async () => {
				const { stderr, count } = await giveUp(() => html(status));
				assert.match(stderr, new RegExp(`諦めました: プロキシが相手に繋げません \\(${status.slice(0, 3)}\\)`));
				assert.doesNotMatch(stderr, /メンテナンス/);
				assert.equal(count, 8, '版を聞く 1 回 + 始めの 1 回 + 繋ぎ直し 6 回');
			});
		}

		// 上限は 60 秒。Rust 版は本当に待つ。node 版は fast-read が 10 秒に縮める
		test('発言の答えが黙って途切れたら、上限で見切り、送り直さない', () =>
			withRelay(onlyAt('/api/say', SILENT), async (relay) => {
				const { code, stderr } = await runCli(withFastRead(cli), SAY, { http_proxy: relay.url }, { limitMs: SLOW_LIMIT_MS });
				assert.equal(code, 1, stderr);
				assert.match(stderr, /プロキシから、応答を受け取れませんでした。届いたか分かりません/);
				assert.match(stderr, /^  送り直す前に、recent で確かめてください$/m);
				assert.equal(relay.raws.length, 2, '送り直した');
			}));

		test('プロキシの名前が引けなくても、その名前を出さない', async () => {
			const { stderr } = await giveUp(asServer, { http_proxy: `http://${USERINFO}@proxy-himitsu.invalid:3128` });
			assert.match(stderr, /サーバーに繋がりません: http:\/\/server\.example:8787 \(プロキシ経由\)/);
			assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
		});

		test('プロキシに繋がる前の失敗なら、発言でも粘り、届いたかの話は出さない', async () => {
			// 何も送っていないので、送り直しても 2 件にならない。ここで止まると、発言が失われる
			const env = { http_proxy: `http://${USERINFO}@proxy-himitsu.invalid:3128` };
			const { code, stderr } = await runCli(cli, SAY, env, { limitMs: SLOW_LIMIT_MS });
			assert.equal(code, EXIT_UNREACHABLE, stderr);
			assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
			assert.doesNotMatch(stderr, /届いたか/);
		});

		test('no_proxy に当たる相手は直接繋ぎ、そのことを案内に添える', async () => {
			const { stderr, count } = await giveUp(asServer, { no_proxy: 'other.test,.example' });
			assert.equal(count, 0, 'プロキシを通っている');
			assert.match(stderr, /サーバーに繋がりません: http:\/\/server\.example:8787 \(no_proxy に当たるので直接\)/);
			assert.match(stderr, /諦めました: 繋がりません \(.+、no_proxy に当たるので直接\)/);
		});

		if (cli.isNode) {
			test('変数が無ければ、案内に何も足さない', async () => {
				const { stderr } = await giveUp(asServer, { http_proxy: '' });
				assert.match(stderr, /^サーバーに繋がりません: http:\/\/server\.example:8787$/m);
				assert.match(stderr, /^諦めました: 繋がりません \(ENOTFOUND\)$/m);
			});

			test('答えずに切られ続けたら、繋がらない扱いで諦める', async () => {
				const { stderr } = await giveUp(() => null);
				assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
			});

			test('応答の途中で切られ続けたら、繋がらない扱いで諦める', async () => {
				const { stderr } = await giveUp(() => BROKEN);
				assert.match(stderr, /諦めました: 繋がりません \(.+、プロキシ経由\)/);
			});

			for (const body of [{ message: 'proxy-himitsu.example' }, { error: 'upstream', detail: 'proxy-himitsu.example' }]) {
				test(`サーバーの文でない JSON の 503 は、プロキシの応答と見なす (${Object.keys(body)})`, async () => {
					const { stderr } = await giveUp(() => json(body, '503 Service Unavailable'));
					assert.match(stderr, /諦めました: プロキシが相手に繋げません \(503\)/);
					assert.doesNotMatch(stderr, /メンテナンス|upstream/);
				});
			}

			test('サーバーのメンテナンスの 503 は、プロキシを通しても今までと同じ', async () => {
				const { stderr } = await giveUp(() => json({ error: 'メンテナンス中です', detail: 'DB を作り直しています', retry_after_sec: 60 }, '503 Service Unavailable'));
				assert.match(stderr, /諦めました: メンテナンス中です \(DB を作り直しています\)/);
				assert.doesNotMatch(stderr, /プロキシが/);
			});
		}
	});
}

// ほとんどの時間を待っているだけなので、2 本の CLI を並べて流す
describe('諦めるまで粘る', { concurrency: 2 }, () => {
	for (const cli of CLIS) giveUpGroup(cli);
});

/*
 * プロキシが断る・答えない・値が使えないときの、CLI の動き (i261227-0a)。
 *
 * 何を守るかと、分け方は client-proxy.test.mjs の頭に書いてある。
 */
import './helpers/no-proxy-env.mjs';
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
	USERINFO, TARGET, CLIS, LANES, json, html, BROKEN, asServer, withRelay, runCli, ME, WHO, SAY, RENAME, onlyAt, useDataDir,
} from './helpers/proxy-relay.mjs';

useDataDir();

for (const cli of CLIS) {
	describe(`${cli.name}: プロキシを通して失敗したとき`, { skip: cli.skip, concurrency: LANES }, () => {
		const via = (answer, args) =>
			withRelay(answer, async (relay) => ({ ...(await runCli(cli, args, { http_proxy: relay.url })), count: relay.raws.length }));

		for (const [what, answer] of [
			['HTML の', () => html('407 Proxy Authentication Required')],
			['error を持つ JSON の', () => json({ error: 'proxy-himitsu.example' }, '407 Proxy Authentication Required')],
		]) {
			test(`${what} 407 は、認証を求めていると言って止まる`, async () => {
				const { code, stderr, count } = await via(answer, WHO);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが認証を求めています \(407\)。張り直しても直りません/);
				assert.equal(count, 2, '粘っている');
			});
		}

		for (const [what, args, path, check] of [
			['発言', SAY, '/api/say', 'recent'],
			['名前の変更', RENAME, '/api/admin/rename', 'recent・who・archives'],
		]) {
			test(`${what}を断られたら (403)、届いたかの確かめ方も添える`, async () => {
				const { code, stderr } = await via(onlyAt(path, html('403 Forbidden')), args);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが応答しました \(403\)/);
				assert.match(stderr, new RegExp(`^  届いたか分かりません。送り直す前に、${check} で確かめてください$`, 'm'));
			});

			test(`${what}で 502 が返ったら、送り直さず、確かめる先を出す`, async () => {
				// 502 は、相手へ渡した後に切れたときにも返る。届いているかもしれない
				const { code, stderr, count } = await via(onlyAt(path, html('502 Bad Gateway')), args);
				assert.equal(code, 1);
				assert.match(stderr, /プロキシが、サーバーの応答を受け取れませんでした \(502\)。届いたか分かりません/);
				assert.match(stderr, new RegExp(`^  送り直す前に、${check} で確かめてください$`, 'm'));
				assert.equal(count, args === SAY ? 2 : 3, '送り直した');
			});
		}

		test('読むだけのコマンドと、発言の 407 には、届いたかの話を出さない', async () => {
			const read = await via(() => html('403 Forbidden'), WHO);
			const said = await via(onlyAt('/api/say', html('407 Proxy Authentication Required')), SAY);
			for (const { code, stderr } of [read, said]) {
				assert.equal(code, 1);
				assert.doesNotMatch(stderr, /届いたか/);
			}
		});

		for (const status of ['403 Forbidden', '302 Found', '200 OK']) {
			test(`${status} の HTML は、番号を添えて止まる`, async () => {
				const { code, stdout, stderr } = await via(() => html(status), WHO);
				assert.equal(code, 1);
				assert.match(stderr, new RegExp(`プロキシが応答しました \\(${status.slice(0, 3)}\\)`));
				// サーバーの答えではないので、環境の印も出さない
				assert.equal(stdout, '');
				assert.doesNotMatch(stderr, /本番|テスト|諦めました/);
			});
		}

		for (const [what, answer] of [
			// 503 も、要求を渡した後に相手が切れたときに返すプロキシがある (Envoy)
			['503 が返ったら', () => html('503 Service Unavailable')],
			['504 が返ったら', () => html('504 Gateway Timeout')],
			['応答の途中で切れたら', () => BROKEN],
			['答えずに切れたら', () => null],
		]) {
			test(`発言して${what}、送り直さず、確かめ方を案内する`, async () => {
				const { code, stdout, stderr, count } = await via((path) => (path.startsWith('/api/say') ? answer() : asServer(path)), SAY);
				assert.equal(code, 1);
				assert.match(stderr, /届いたか分かりません/);
				assert.match(stderr, /recent で確かめてください/);
				assert.doesNotMatch(stdout, /送信しました/);
				assert.equal(count, 2, '送り直した');
			});
		}

		test('サーバーの断り (400 の JSON)は、プロキシを通しても今までと同じ', async () => {
			const { code, stderr } = await via((path) => (path.startsWith('/api/say') ? json({ error: '求め方が違います' }, '400 Bad Request') : asServer(path)), SAY);
			assert.equal(code, 1);
			assert.match(stderr, /エラー \(400\): 求め方が違います/);
		});

		for (const command of [['restart', ME, '--yes'], ['shutdown', ME, '--yes'], ['admin', 'token', 'list']]) {
			test(`${command[0]} は、何も送らずに止まる`, async () => {
				const { code, stderr, count } = await via(asServer, [...command, '--admin-token', 'dummy', '-u', TARGET]);
				assert.equal(code, 1);
				assert.match(stderr, new RegExp(`^${command[0]} は、プロキシを通して送れません`));
				assert.equal(count, 0, '送っている');
			});
		}

		for (const [what, value] of [
			['https://', `https://${USERINFO}@proxy-himitsu.example:3128`],
			['socks5://', `socks5://${USERINFO}@proxy-himitsu.example:1080`],
			['ポートが読めない', `http://${USERINFO}@proxy-himitsu.example:abc`],
			['% が壊れた', 'http://himitsu-user:50%off@proxy-himitsu:3128'],
		]) {
			test(`${what} 値は、繋がずに止まり、使える形を案内する`, async () => {
				const { code, stdout, stderr } = await runCli(cli, WHO, { http_proxy: value });
				assert.equal(code, 2);
				assert.match(stderr, /環境変数 http_proxy の値は、プロキシとして使えません/i);
				assert.match(stderr, /http:\/\/ホスト:ポート/);
				assert.equal(stdout, '');
				assert.doesNotMatch(stderr, /繋がりません|諦めました/);
			});
		}
	});
}

test('2 本の CLI で、プロキシのときの文と終了コードが同じ', { skip: CLIS[1].skip }, async () => {
	const same = async (args, env) => {
		const [a, b] = await Promise.all(CLIS.map((cli) => runCli(cli, args, env)));
		assert.equal(b.out, a.out);
		assert.equal(b.code, a.code);
		assert.notEqual(a.code, 0);
	};
	for (const [args, answer] of [
		[WHO, () => html('407 Proxy Authentication Required')],
		[WHO, () => html('403 Forbidden')],
		[SAY, onlyAt('/api/say', html('502 Bad Gateway'))],
		[SAY, onlyAt('/api/say', html('403 Forbidden'))],
		[SAY, onlyAt('/api/say', BROKEN)],
		[RENAME, onlyAt('/api/admin/rename', html('403 Forbidden'))],
		[['restart', ME, '--yes', '--admin-token', 'dummy', '-u', TARGET], asServer],
	]) {
		await withRelay(answer, (relay) => same(args, { http_proxy: relay.url }));
	}
	await same(WHO, { http_proxy: 'https://proxy-himitsu.example:1' });
});

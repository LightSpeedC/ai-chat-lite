/*
 * CLI 1 回 (起動から終わりまで)の時間を、2 つの作りで比べる。
 *
 *   node tools/40_test/measure-cli-roundtrip.mjs <直す前> <直した後> [回数]
 *
 * <直す前>・<直した後> には、exe か chat.mjs を渡す。chat.mjs なら node で起こす。
 *
 * 【なぜ要るか】
 * CLI の通信に手を入れると、環境変数を読む・応答を見分けるなどの処理が足される。
 * プロキシの変数が無い PC で遅くなっていないことを、数字で確かめる (i261227-0a)。
 *
 * 【測り方の決めごと】
 *   相手はこの道具の中に立てる   サーバーの処理の揺れを混ぜない。本番にも繋がない
 *   1 回ごとに交互に起こす       先に測ったほうの有利・不利と、途中の負荷の変化を消す
 *   始めの 5 回は捨てる          ファイルのキャッシュが冷たい
 *   中央値と最小値を出す         平均は、たまたま遅い 1 回に引かれる
 */
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const WARMUP = 5;

const [beforePath, afterPath, timesText = '60'] = process.argv.slice(2);
if (!beforePath || !afterPath || !existsSync(beforePath) || !existsSync(afterPath) || !/^[1-9]\d*$/.test(timesText)) {
	console.error('使い方: node tools/40_test/measure-cli-roundtrip.mjs <直す前> <直した後> [回数]');
	process.exit(2);
}

const answer = (sock) => {
	sock.on('error', () => {});
	sock.once('data', (chunk) => {
		const body = chunk.includes('/api/version') ? '{"env":"test"}' : '{"connectors":[]}';
		sock.end(`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
	});
};

/*
 * localhost の 2 つの番地 (127.0.0.1 と ::1)の両方で待つ。片方だけだと、CLI が
 * もう片方を先に試して 2 秒ほど待たされ、CLI ではなくその待ちを測ることになる。
 */
const servers = [createServer(answer), createServer(answer)];
await new Promise((ok) => servers[0].listen(0, '127.0.0.1', ok));
const port = String(servers[0].address().port);
await new Promise((ok, ng) => servers[1].on('error', ng).listen(Number(port), '::1', ok));

/** 変数の無い PC と同じにする */
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?|no|all)_proxy$/i.test(k)));
env.AICHAT_DATA = join(root, 'tmp', '_data', 'measure-cli');

/** who を 1 回流し、かかった時間 (ミリ秒)を返す */
function once(path) {
	const isScript = path.endsWith('.mjs');
	const args = [...(isScript ? [path] : []), 'who', '-p', port];
	return new Promise((ok, ng) => {
		const startedAt = performance.now();
		const child = spawn(isScript ? process.execPath : path, args, { env, stdio: 'ignore', windowsHide: true });
		child.on('error', ng);
		child.on('exit', (code) => (code === 0 ? ok(performance.now() - startedAt) : ng(new Error(`終了コード ${code}`))));
	});
}

const spent = { before: [], after: [] };
for (let i = 0; i < WARMUP + Number(timesText); i++) {
	// 毎回順を入れ替える
	const order = i % 2 === 0 ? ['before', 'after'] : ['after', 'before'];
	for (const which of order) {
		const ms = await once(which === 'before' ? beforePath : afterPath);
		if (i >= WARMUP) spent[which].push(ms);
	}
}
for (const s of servers) s.close();

for (const [which, label] of [['before', '直す前'], ['after', '直した後']]) {
	const sorted = spent[which].sort((a, b) => a - b);
	const median = sorted[Math.floor(sorted.length / 2)];
	console.log(`${label}: 中央値 ${median.toFixed(1)} ms / 最小 ${sorted[0].toFixed(1)} ms (${sorted.length} 回)`);
}

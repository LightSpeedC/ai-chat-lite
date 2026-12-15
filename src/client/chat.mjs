import { basename, join } from 'node:path';
import { writeFileSync, mkdirSync, appendFileSync, existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';

import { ROOT, PORT, DEFAULT_ROOM, MAX_WAIT_SEC, IS_TEST } from '../server/config.mjs';
import { nowJst, jstBefore } from '../server/time.mjs';
import { resolveDateTimeArg } from './since-parse.mjs';
import {
	WAIT_UNITS,
	DEFAULT_WAIT_SEC,
	ID_WRAP,
	ID_PATTERN,
	OPTIONS,
	COMMANDS,
	ADMIN_COMMANDS,
	REMOVED,
	REMOVED_COMMANDS,
	RETRY_INTERVAL_SEC,
	RETRY_TIMES,
	EXIT_UNREACHABLE,
	FLAGS,
} from './options.mjs';
import {
	splitRedundant,
	pickWaiters,
	planUnwait,
	unwaitExitCode,
	roomsFrom as roomsFromShared,
	roomsArg,
} from './waiters-pick.mjs';
import { listProcesses } from './proc-list.mjs';
import { describePositions, describeRooms } from './positions.mjs';

/**
 * ai-chat-lite の CLI クライアント。
 *
 * AI セッションと人間の両方が同じものを使う。DB は触らず、すべて HTTP 越しに行う。
 * wait は「1 回待って、結果を出して終わる」形にしてあり、自分ではループしない。
 * そのままサブエージェントに渡せるようにするため。
 */

/** ID を使わないコマンド。読むだけなので名乗る必要がない */
const READ_ONLY = new Set(['recent', 'who', 'dump', 'archives', 'admin']);

const STATUS_MARK = { online: '●', grace: '◐', offline: '○' };

/**
 * 前面のツール実行が背面に移されるまでの秒数。
 *
 * 打ち切られるのではない。プロセスはそのまま走り続ける。
 * ただしそれまで呼び出し側が待たされるため、これを超える設定には警告を出す。
 */
const FOREGROUND_SEC = 600;

// --- 引数 ---

const [, , command, ...rest] = process.argv;

/**
 * コマンドを含めた引数の全体。
 *
 * 値を取らない旗 (--help)と廃止したオプションは、ここを見る。
 * `chat.mjs -h` のように旗を先頭に置くと command 側に入り、rest には来ない。
 */
const WORDS = process.argv.slice(2);

/** 長い名前から短い名前を引く。定義に無い名前を渡したら気づけるよう、引く側で例外にする */
const SHORT_OF = new Map(OPTIONS.map((o) => [o.long, o.short]));

for (const [name, { short, hint }] of REMOVED) {
	const given = WORDS.includes(`--${name}`) ? `--${name}` : short && WORDS.includes(`-${short}`) ? `-${short}` : null;
	if (given) {
		console.error(`${given} は廃止されました。`);
		console.error(`  ${hint}`);
		process.exit(2);
	}
}

/*
 * 廃止したコマンドは、何も実行せず案内だけを出して終わる。
 * ID も接続先も要らない。繋ぎに行く前に止めるので、サーバーが止まっていても同じ答えになる。
 */
const removedCommand = REMOVED_COMMANDS.get(command);
if (removedCommand) {
	console.error(`${command} は廃止されました。`);
	console.error(`  ${removedCommand.hint}`);
	process.exit(2);
}

/**
 * --name value 形式のオプションを取り出す。短い形 (-x)も同じ値として受ける。
 *
 * 長い形を先に見る。両方書かれたときは長い形が勝つ。
 */
function option(name, fallback = null) {
	if (!SHORT_OF.has(name)) throw new Error(`OPTIONS に無いオプションです: ${name}`);
	const short = SHORT_OF.get(name);
	const flags = short ? [`--${name}`, `-${short}`] : [`--${name}`];
	for (const flag of flags) {
		const i = rest.indexOf(flag);
		if (i >= 0 && rest[i + 1] !== undefined) return rest[i + 1];
	}
	return fallback;
}

/**
 * 値を取らないオプション (--help など)が渡されたかを見る。
 *
 * option() は「次の引数が値」という前提なので、旗として使うものはこちらで見る。
 */
function hasFlag(name) {
	if (!SHORT_OF.has(name)) throw new Error(`OPTIONS に無いオプションです: ${name}`);
	const short = SHORT_OF.get(name);
	return WORDS.includes(`--${name}`) || (short ? WORDS.includes(`-${short}`) : false);
}

/**
 * 接続先を決める。
 *
 * --url はホストごと、--port は localhost のポートだけを変える。
 * 同じことを 2 通りで書けるため、両方あればエラーにする。片方を黙って
 * 優先すると、書いたつもりの側が効かずに気づけない。
 *
 * 既定値を持たない。環境変数も見ない。指定が無ければ null を返し、
 * 繋ぐ直前にエラーで止める。既定を本番のポートにすると、
 * テストのつもりで叩いたものが本番に入る。実際にそれが起きた。
 *
 * ここで止めずに null を返すのは、--help を接続先なしで出せるようにするため。
 */
function resolveBase() {
	const url = option('url');
	const port = option('port');
	if (url !== null && port !== null) {
		console.error('--url と --port は同時に指定できません。どちらか一方にしてください。');
		process.exit(2);
	}
	if (url !== null) return url.replace(/\/+$/, '');
	if (port !== null) {
		if (!/^\d+$/.test(port)) {
			console.error(`--port には数だけを渡してください: ${port}`);
			process.exit(2);
		}
		return `http://localhost:${port}`;
	}
	return null;
}

const BASE = resolveBase();

/**
 * 名乗る ID を渡す場所。コマンドの直後の位置引数に固定する。
 *
 * オプション (--connector-id / -c)は廃止した。オプションはコマンドの前にも
 * 後ろにも書けるため、プロセス一覧から待受けを探すときに並びが定まらない。
 * コマンドの次の語に固定すれば、探す側が場所を決め打ちできる。
 *
 * 自動で決めない。既定値も持たず、カレントのフォルダ名からも採らない。
 * 取り違えた名前で名乗ると connectors とログに残り、後から消せない。
 * 実際に ID は project フォルダ名と一致しないものが使われている (agent-rules、
 * human)。一致を前提にした実装は取り違える。
 *
 * 環境変数でも受けない。環境変数はプロセス一覧に出ないため、動いている
 * 待受けがどのプロジェクトのものか分からなくなる。
 */
const READ_ONLY_COMMAND = READ_ONLY.has(command);

/** 位置引数の全体。名乗る ID もここに入る */
const ARGS = positionals();

/**
 * 名乗る ID を除いた位置引数。本文・対象・番号はここから取る。
 *
 * 読むだけのコマンドは ID を取らないので、そのまま全部が中身になる。
 */
const TAIL = READ_ONLY_COMMAND ? ARGS : ARGS.slice(1);

let CONNECTOR_ID = null;

/**
 * :id: の囲みを剥がして中身を返す。形が違えば止める。
 *
 * 囲みが無いものを黙って受けると、新しい形と古い形が混ざる。混ざると
 * 「コマンドの次の語が ID」という前提が崩れ、探す側が場所を決め打ちできない。
 * それが廃止の目的そのものなので、ここは緩めない。
 */
function unwrapId(raw, where) {
	const w = ID_WRAP;
	if (raw.length > w.length * 2 && raw.startsWith(w) && raw.endsWith(w)) {
		const id = raw.slice(w.length, -w.length);
		if (new RegExp(ID_PATTERN).test(id)) return id;

		console.error(`ID に使えない文字が入っています (${where}): ${raw}`);
		console.error('  使えるのは英数字・ハイフン・下線・ピリオドだけです。ピリオドは先頭と末尾には置けません。');
		process.exit(2);
	}

	console.error(`ID は ${w} で囲んでください (${where}): ${raw}`);
	console.error(`  例: ${w}${raw.replaceAll(w, '')}${w}`);
	process.exit(2);
}

function requireConnectorId() {
	if (CONNECTOR_ID) return CONNECTOR_ID;

	const raw = ARGS[0] ?? null;
	if (raw === null) {
		console.error('名乗る ID が指定されていません。');
		console.error('');
		console.error(`  ${command} の直後に、コロンで囲んで置いてください:`);
		console.error(`    ${command} ${ID_WRAP}${basename(process.cwd())}${ID_WRAP}`);
		console.error('');
		console.error('  自分の project フォルダ名にしておくと、誰の発言か分かりやすくなります。');
		// 2 = 使い方の誤り。囲みの誤り・本文の不足・接続先の不足と揃える
		process.exit(2);
	}

	CONNECTOR_ID = unwrapId(raw, `${command} の直後`);
	return CONNECTOR_ID;
}

/** 繋ぐ前に接続先を確かめる。既定値を持たないので、指定が無ければここで止まる */
function requireBase() {
	if (BASE) return BASE;
	console.error('接続先が指定されていません。--port <ポート> か --url <URL> を渡してください。');
	console.error(`  本番: --port ${PORT}`);
	console.error('  テスト用: 置き場の server.json の port を使う');
	process.exit(2);
}

/**
 * 最大どれだけ待つかを秒で返す。0 は上限なし。
 *
 * 単位ごとにオプションを持つので、2 つ以上あればエラーにする。足したり
 * 後勝ちにしたりすると、書いたつもりの側が効かずに気づけない。
 *
 * `Number(x) || 既定値` と書いてはいけない。0 は falsy なので、
 * 「上限なし」と書いたつもりが既定の 12 時間に化ける。
 */
function resolveWaitSec() {
	const given = WAIT_UNITS.map((u) => ({ ...u, raw: option(u.long) })).filter((u) => u.raw !== null);

	if (given.length > 1) {
		const names = given.map((u) => `--${u.long}`).join(' と ');
		console.error(`待つ長さは 1 つだけ指定してください: ${names} が両方あります。`);
		process.exit(2);
	}
	if (given.length === 0) return { sec: DEFAULT_WAIT_SEC, fromDefault: true };

	const [u] = given;
	if (!/^\d+$/.test(u.raw)) {
		console.error(`--${u.long} には 0 以上の数だけを渡してください: ${u.raw}`);
		process.exit(2);
	}
	return { sec: Number(u.raw) * u.sec, fromDefault: false };
}

/** 待つ長さを人が読む形にする。0 は上限なし */
function describeWait(sec) {
	if (sec === 0) return '上限なし';
	if (sec % 3600 === 0) return `${sec / 3600} 時間`;
	if (sec % 60 === 0) return `${sec / 60} 分`;
	return `${sec} 秒`;
}

/** オプションでない最初の引数 \(本文など\) */
function positionals() {
	const args = [];
	for (let i = 0; i < rest.length; i++) {
		if (rest[i].startsWith('--') || rest[i].startsWith('-')) {
			// 旗 (値を取らないもの)は値を飛ばさない。飛ばすと次の位置引数が消える
			if (!FLAGS.has(rest[i])) i++;
			continue;
		}
		args.push(rest[i]);
	}
	return args;
}

/** 名乗る ID を除いた最初の位置引数 \(本文・戻す番号など\) */
function positional() {
	return TAIL[0] ?? null;
}

/** --to のように、値が ID のオプションを読む。囲みを剥がして返す */
function optionalWrappedId(name) {
	const raw = option(name);
	return raw === null ? null : unwrapId(raw, `--${name}`);
}

/**
 * ID を読む。コロンで囲んでいれば剥がし、囲んでいなければそのまま使う。
 *
 * --from はコロンの有無を問わない。--to や waiters の囲み必須は
 * 「前方一致で探す式に埋め込むため」の制約だが、--from は完全一致の
 * SQL 条件 (from_connector_id = ?)にするだけなので、その制約が要らない。
 */
function optionalFlexibleId(name) {
	const raw = option(name);
	if (raw === null) return null;

	const w = ID_WRAP;
	const id = raw.length > w.length * 2 && raw.startsWith(w) && raw.endsWith(w) ? raw.slice(w.length, -w.length) : raw;

	if (new RegExp(ID_PATTERN).test(id)) return id;

	console.error(`ID に使えない文字が入っています (--${name}): ${raw}`);
	console.error('  使えるのは英数字・ハイフン・下線・ピリオドだけです。ピリオドは先頭と末尾には置けません。');
	process.exit(2);
}

/** 発言番号 msg_id の形 (m + yymmdd + - + nn)。作り方は src/server/msg-id.mjs */
const MSG_ID_RE = /^m\d{6}-[0-9a-km-z]{2,}$/;

/**
 * 発言の指し方を読む。msg_id (m261117-0c) か、今までの msg_seq (#2031 と 2031)。
 * 先頭の # は落とす。今までの出力に #2031 と出ていたので、貼られても通るようにする。
 * どちらでもなければ null。
 * @returns {{msg_id?: string, msg_seq?: number} | null}
 */
function parseMsgRef(raw) {
	const value = String(raw).replace(/^#/, '');
	if (MSG_ID_RE.test(value) && nnLengthFits(value.slice(8))) return { msg_id: value };
	// 精度が落ちる大きさの数は送らない (Rust 版は i64 に収まらない数を止める)
	if (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) >= 1) {
		return { msg_seq: Number(value) };
	}
	return null;
}

/**
 * nn の桁数が、先頭の z の数 k に合うか (全体で 2 + 2k 桁、z を除いた残りが 2 + k 桁)。
 * サーバーの nnToCount (src/server/msg-id.mjs) と同じ見方。
 */
function nnLengthFits(nn) {
	let k = 0;
	while (nn[k] === 'z') k++;
	return nn.length === 2 + 2 * k;
}

/**
 * --reply-to の値を読む。渡されなければ空のオブジェクト。
 * 返すのは API にそのまま足す項目 (reply_to_msg_id か reply_to_msg_seq)。
 */
function replyToFields() {
	const raw = option('reply-to');
	if (raw === null) return {};

	const ref = parseMsgRef(raw);
	if (!ref) {
		console.error(`--reply-to には発言番号を渡してください: ${raw}`);
		console.error('  番号は出力の見出しに m261117-0c の形で出ています。');
		process.exit(2);
	}
	return ref.msg_id ? { reply_to_msg_id: ref.msg_id } : { reply_to_msg_seq: ref.msg_seq };
}

const ROOM = option('room', DEFAULT_ROOM);

// --- 通信 ---

/*
 * テスト用のサーバーへ繋ぐためのアクセストークン。
 *
 * テスト環境はアクセストークンを持たない相手を断る。他プロジェクトが誤って
 * テスト環境へ繋いでも、テスト中のデータに混ざらないようにするため。
 *
 * 値は起動のたびに変わり、テスト用サーバーの置き場の server.json に書かれる。
 * それを読まないと分からないので、知らない相手は繋げない。
 *
 * 引数で渡す。環境変数にしないのは、口を増やさないため。
 * 本番では要らないので、渡さなければ何も付かない。
 */
const ACCESS_TOKEN = option('access-token', '');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** このコマンドが繋ぎ直す回数 */
const retryTimes = RETRY_TIMES[command] ?? RETRY_TIMES.default;

/**
 * HTTP を 1 往復し、本文を JSON として読んで返す。
 *
 * 【なぜ fetch を使わないか】
 * node の fetch は Windows で 1 往復ごとに 15 ms ほど待たされる (課題 i260912-02)。
 * 最小は 0.36 ms まで下がるので返せないのではなく、待たされている。Windows の
 * 既定のタイマー解像度 15.6 ms と一致する。node:http なら 0.2 ms で返り、
 * bun で動かしても同じ速さになる。
 *
 * 【agent を持たない理由】
 * CLI は数回叩いて終わる。keepAlive の Agent を持つとソケットが開いたまま残り、
 * プロセスが終わらなくなる。繋ぎ直しの分は localhost では 0.1 ms ほどで、
 * 消した 15 ms に比べれば無視できる。
 *
 * 例外は fetch と揃えてある。繋がらないときの code は fetch が err.cause.code、
 * node:http は err.code に入れるため、呼ぶ側は両方を見る。
 *
 * @param {string} url 宛先
 * @param {{method?: string, headers?: Record<string, string>, body?: string, timeoutMs?: number}} [init]
 * @returns {Promise<{status: number, ok: boolean, json: any}>}
 */
function httpJson(url, init = {}) {
	const { method = 'GET', headers = {}, body = null, timeoutMs = 0 } = init;
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

		const req = send(
			target,
			{
				method,
				agent: false,
				headers: {
					...headers,
					...(body === null ? {} : { 'Content-Length': Buffer.byteLength(body) }),
				},
			},
			(res) => {
				const chunks = [];
				res.on('data', (chunk) => chunks.push(chunk));
				res.on('end', () => {
					const text = Buffer.concat(chunks).toString('utf8');
					let json = {};
					// 本文が JSON でないことはある (502 の HTML 等)。fetch 版も同じように黙って空にしていた
					try {
						json = text ? JSON.parse(text) : {};
					} catch {
						json = {};
					}
					const status = res.statusCode ?? 0;
					resolve({ status, ok: status >= 200 && status < 300, json });
				});
			}
		);

		req.on('error', reject);

		/*
		 * 待つ長さを渡されたときだけ時間を切る。
		 *
		 * 既定で切らないのは wait があるため。long-poll は 1 往復が 240 秒で、
		 * 短い上限を置くと待受けがそこで切れる。
		 */
		if (timeoutMs > 0) {
			req.setTimeout(timeoutMs, () => {
				req.destroy(Object.assign(new Error('時間切れ'), { code: 'ETIMEDOUT' }));
			});
		}

		if (body !== null) req.write(body);
		req.end();
	});
}

/**
 * サーバーを呼ぶ。繋がらないときと、メンテナンス中 (503)のときは繋ぎ直す。
 *
 * 出すのは始めの 1 行と、諦めたときの 1 行だけ。黙ると固まったように見えるが、
 * 60 回すべて出すと 60 行になる。
 */
async function call(path, init) {
	const base = requireBase();
	const headers = { ...(init?.headers ?? {}) };
	if (ACCESS_TOKEN) headers['X-AiChat-Access-Token'] = ACCESS_TOKEN;

	let announced = false;
	let lastReason = '';

	for (let attempt = 0; attempt <= retryTimes; attempt++) {
		if (attempt > 0) await sleep(RETRY_INTERVAL_SEC * 1000);

		let res;
		try {
			res = await httpJson(base + path, { ...init, headers });
		} catch (err) {
			// node:http は err.code、fetch は err.cause.code に入れる。移したので両方を見る
			lastReason = `繋がりません (${err?.code ?? err?.cause?.code ?? err?.message ?? err})`;
			if (!announced && retryTimes > 0) {
				console.error(`サーバーに繋がりません: ${base}`);
				console.error(`  ${describeRetry()}繋ぎ直します`);
				announced = true;
			}
			continue;
		}

		const json = res.json;

		// メンテナンス中。落ちているのではないので、同じように粘る
		if (res.status === 503) {
			lastReason = `メンテナンス中です (${json.detail ?? '理由の記載なし'})`;
			if (!announced && retryTimes > 0) {
				console.error(`メンテナンス中です: ${json.detail ?? '理由の記載なし'}`);
				console.error(`  ${describeRetry()}繋ぎ直します`);
				announced = true;
			}
			continue;
		}

		if (!res.ok) {
			console.error(`エラー (${res.status}): ${json.error ?? '不明'}`);
			if (json.detail) console.error(`  ${json.detail}`);
			process.exit(1);
		}
		return json;
	}

	console.error(`諦めました: ${lastReason}`);
	if (retryTimes > 0) console.error(`  ${describeRetry()}繋がりませんでした`);
	console.error('  サービスが動いているか確認してください');
	console.error('  例: deploy\\node-ai-chat-lite-winsw.exe status');
	process.exit(EXIT_UNREACHABLE);
}

/** 「10 分 \(10 秒 × 60 回\)まで」のような文字列を作る */
function describeRetry() {
	if (retryTimes === 0) return '';
	const sec = RETRY_INTERVAL_SEC * retryTimes;
	const span = sec % 60 === 0 ? `${sec / 60} 分` : `${sec} 秒`;
	return `${span} (${RETRY_INTERVAL_SEC} 秒 × ${retryTimes} 回)まで`;
}

const postJson = (path, body, extraHeaders = {}) =>
	call(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
		body: JSON.stringify(body),
	});

// --- 管理者トークン (i261124-02) ---

/** 接続先が、この PC (localhost・127.0.0.1・[::1]) か */
function isLoopbackBase(base) {
	try {
		const host = new URL(base).hostname.toLowerCase();
		return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
	} catch {
		return false;
	}
}

/** ファイルの値の前後の空白・BOM・CRLF を取る */
function cleanToken(text) {
	return String(text).replace(/^﻿/, '').trim();
}

/**
 * 管理者トークンを探して { value, from } を返す。見つからなければ null。
 *
 * 探す順は --admin-token → 環境変数 AICHAT_ADMIN_TOKEN → プロジェクトの根の _secrets/admin.token。
 * ファイルは、接続先が同じ PC のときだけ読む。--url が別のホストなら、local の値は送らない
 * (よそのサーバーへ出さないため)。現在のフォルダは使わない (他プロジェクトから呼ばれるため)。
 */
function findAdminToken() {
	const given = option('admin-token');
	if (given !== null && cleanToken(given) !== '') return { value: cleanToken(given), from: '--admin-token' };

	const env = process.env.AICHAT_ADMIN_TOKEN;
	if (env !== undefined && cleanToken(env) !== '') return { value: cleanToken(env), from: '環境変数 AICHAT_ADMIN_TOKEN' };

	const file = join(ROOT, '_secrets', 'admin.token');
	if (isLoopbackBase(requireBase()) && existsSync(file)) {
		const value = cleanToken(readFileSync(file, 'utf8'));
		if (value !== '') return { value, from: '_secrets/admin.token' };
	}
	return null;
}

/** 管理者の口に付けるヘッダ。見つからなければ送らずに止まる (終了コード 1) */
function adminHeaders() {
	const found = findAdminToken();
	if (found) return { 'X-AiChat-Admin-Token': found.value };

	console.error('管理者トークンが見つかりません。送らずに終わります。');
	console.error('  探した場所: --admin-token、環境変数 AICHAT_ADMIN_TOKEN、プロジェクトの _secrets/admin.token');
	if (!isLoopbackBase(requireBase())) {
		console.error('  接続先が別の PC なので、_secrets/admin.token は読みません。--admin-token か環境変数で渡してください。');
	}
	process.exit(1);
}

// --- 表示 ---

/**
 * 発言を 1 行にする。
 *
 * 見出しに msg_id (m261117-0c) を出す。これが無いと、受け取った発言に
 * 返信しようにも指す先を書けない。# は付けない (#1234 は GitHub の issue 番号に
 * 自動でリンクされ、誤読されるため。i261110-03)。m で始まるので、日付との境目も明らか。
 *
 * 仕組みからの発言 (join / leave / archive / notice)にも番号を出す。
 * 種別で出し分けると、読み手が「番号が無い行は何か」を考えることになる。
 */
/** 発言の区切り。本文が何十行あっても切れ目が分かるようにする */
const SEPARATOR = '────────';

/**
 * 1 件を「見出しの行 ＋ 本文」に整える。
 *
 * 頭にルームを出すのは、1 本の待受けが複数のルームを見られるようになったため。
 * 1 つしか見ていなくても出す。出し分けると、読み手が「無い行は何か」を考えることになる。
 *
 * 番号 (msg_id)が要るのは、受け取った発言へ返信するときに指す先を書くためである。
 * 仕組みからの発言 (join / leave / archive / notice)にも同じ形で出す。
 */
function formatMessage(m) {
	const head = `${SEPARATOR} [${m.room_id}] ${m.msg_id} ${m.sent_at}`;
	if (m.msg_kind !== 'say') return `${head}\n${m.msg_body}`;

	const to = m.to_connector_id ? ` @${m.to_connector_id}` : '';
	// 指す先の行が無いとき (まだ採番されていない番号など) は、渡された msg_seq をそのまま出す
	const replyRef = m.reply_to_msg_id ?? m.reply_to_msg_seq;
	const reply = replyRef ? ` ↳${replyRef}` : '';
	return `${head} ${m.from_connector_id}${to}${reply}\n${m.msg_body}`;
}

function printMessages(messages) {
	for (const m of messages) {
		console.log('');
		console.log(formatMessage(m));
	}
}

// --- コマンド ---

async function cmdJoin() {
	const role = option('role', 'ai');
	const result = await postJson('/api/join', { connector_id: CONNECTOR_ID, connector_role: role, room_id: ROOM });
	console.log(`${CONNECTOR_ID} として ${result.room_id} に参加しました`);
	console.log(`参加者 ${result.connectors.length} 人:`);
	for (const u of result.connectors) {
		console.log(`  ${STATUS_MARK[u.status]} ${u.connector_id} (${u.status_label})`);
	}
}

async function cmdSay() {
	const body = positional();
	if (!body) {
		console.error(`本文を指定してください: say ${ID_WRAP}<自分のID>${ID_WRAP} "本文" [--to ${ID_WRAP}<相手>${ID_WRAP}] [--reply-to <発言番号>]`);
		// 書き忘れは使い方の誤りなので 2。ここだけ 1 を返していて C# 版と食い違っていた
		process.exit(2);
	}
	const message = await postJson('/api/say', {
		from_connector_id: CONNECTOR_ID,
		room_id: ROOM,
		to_connector_id: optionalWrappedId('to'),
		...replyToFields(),
		msg_body: body,
	});
	console.log(`送信しました (${message.msg_id})`);
}

/*
 * 待受けの記録を残す。
 *
 * 待受けは背面で走るため、外から止められると何も残らない。終了コードだけが
 * 呼び出し側に届き、「いつまで生きていたか」が分からない。
 *
 * そこで 1 回の long-poll が返るたびに 1 行書く。最後の行の時刻が
 * 「最後に生きていた時刻」になるので、止められた時刻が分かる。
 *
 * 置き場は logs/client/yyyymmdd-hhmmss-<名乗る ID>.log。起動ごとに 1 本。
 * 名前の先頭を日時にすると、名前順がそのまま時系列順になる。
 *
 * 記録するのは wait だけにする。他のコマンドは短時間で終わり、出力は
 * 呼び出し側が見ている。残す意味があるのは、誰も見ていない間に落ちるものだけ。
 */

/** この待受けの記録先。開くのは wait のときだけ */
let waitLogPath = null;

/** yyyymmdd-hhmmss。JST で組み立てる */
function logStamp() {
	const jst = new Date(Date.now() + 9 * 3600 * 1000);
	const p = (n) => String(n).padStart(2, '0');
	return (
		`${jst.getUTCFullYear()}${p(jst.getUTCMonth() + 1)}${p(jst.getUTCDate())}` +
		`-${p(jst.getUTCHours())}${p(jst.getUTCMinutes())}${p(jst.getUTCSeconds())}`
	);
}

/**
 * 記録を始める。書けなければ黙って諦める (待受けは続ける)。
 *
 * テストのときは書かない。単体テストが cmdWait を呼ぶため、置き場に
 * test- で始まる記録が溜まる。実際に 7 本溜まった。
 * 置き場が本番かどうかで判断する (AICHAT_DATA を差し替えていればテスト)。
 */
function openWaitLog() {
	if (IS_TEST) return;
	try {
		const dir = join(ROOT, 'logs', 'client');
		mkdirSync(dir, { recursive: true });
		waitLogPath = join(dir, `${logStamp()}-${CONNECTOR_ID}.log`);
	} catch {
		waitLogPath = null;
	}
}

/**
 * 1 行書く。書式はサーバーのログに揃える (日時 + レベル + 本文)。
 *
 * 失敗しても黙って捨てる。記録のために待受けを止めるのは本末転倒である。
 */
function writeWaitLog(level, body) {
	if (!waitLogPath) return;
	try {
		appendFileSync(waitLogPath, `${nowJst()} ${level.padEnd(5)} ${body}\n`, 'utf8');
	} catch {
		/* 書けなくても続ける */
	}
}

async function cmdWait() {
	const { sec: limitSec, fromDefault } = resolveWaitSec();
	const unlimited = limitSec === 0;
	const label = describeWait(limitSec);

	/*
	 * 1 回の long-poll は MAX_WAIT_SEC (240 秒)で必ず返る。サーバー側で
	 * これ以上引き延ばすと、途中の切断に気づけないまま握り続けることになる。
	 * 代わりに、返ってきたら黙って張り直す。呼ぶ側から見ると 1 回の実行で
	 * 長く待てる。何回に分かれたかは呼ぶ側には関係がないので出さない。
	 */
	if (!fromDefault && !unlimited && limitSec > FOREGROUND_SEC) {
		/*
		 * 括弧は「11 分」を秒に直して見せるためのもの。--wait-sec で
		 * 指定されたときは label 自体が秒なので、同じ値が 2 度出る。
		 */
		const detail = label === `${limitSec} 秒` ? label : `${label} (${limitSec} 秒)`;
		console.error(`${detail}待つ設定です。`);
		console.error(`  前面で呼ぶと ${FOREGROUND_SEC} 秒で背面に移されます。プロセスは走り続けますが、`);
		console.error('  それまでの間、呼び出し側は待たされます。');
		console.error('  はじめから run_in_background で呼んでください。');
		console.error('');
	}

	/*
	 * 参加・離脱では起こさない。
	 *
	 * public には join と leave が数分ごとに流れるため、既定のままだと 12 時間を
	 * 指定しても数分で返っていた。ルールは「参加・離脱の記録は伝えない」なので、
	 * 読まずに捨てるもので起こされていたことになる。
	 *
	 * 絞るのはサーバー側にする。ここで捨てて待ち直すと、下の waited += wait が
	 * 「待ち切った」前提で加算しているため、実際の経過より速く上限に達する。
	 * 除いた分もサーバーがカーソルを進めるので、取りこぼしにはならない。
	 */
	const withJoins = hasFlag('with-joins');
	const excludeParam = withJoins ? '' : '&exclude=join,leave';

	/*
	 * 初めての接続なら案内を出す (i260909-01)。
	 *
	 * かつては「参加より前の発言は待たない」だったが、i260920-01 で初回の起点を
	 * 「当日 0 時・6 時間前の古い方」に変えたため、その起点より前だけが対象になった
	 * (USAGE「どこまで読んだかは覚えている」)。資料に書いてあるが、読んでいても
	 * 初回は踏むという報告があった。それより古い過去ログを自動で流し込むのではなく、
	 * recent で自分から取りに行く形を案内するだけにする。
	 */
	const cursorStatus = await call(
		`/api/cursor-status?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(ROOM)}`
	);
	if (cursorStatus.first_time) {
		const port = option('port');
		const where = port !== null ? `-p ${port}` : `-u ${option('url')}`;
		/*
		 * 初めてなのは、指定したルームのうち一部だけのことがある
		 * (first_time はいずれか 1 つでも初めてなら true)。
		 */
		const firstRooms = cursorStatus.rooms.filter((r) => r.first_time).map((r) => r.room_id);
		console.log(`初めての接続です (${firstRooms.join(', ')})。当日 0 時・6 時間前の古い方より前の発言は待ちません。それより古い過去が必要なら recent で取ってください (例):`);
		/*
		 * 見本には -r を必ず付ける (レビュー #21 high 3)。
		 *
		 * recent の既定は public なので、付けずに写されると「初めてだと言った
		 * ルーム」ではなく public を見ることになり、取れると言われた過去が
		 * 出てこない。recent は 1 ルームずつなので、ルームごとに見本を出す。
		 */
		for (const room of firstRooms) {
			console.log(`    aichat recent --find "ルール" ${where} -r ${room}   # ${room} のルール変更の周知をまとめて見る`);
			console.log(`    aichat recent --since-day 1 ${where} -r ${room}     # ${room} の 1 日前からの発言を見る`);
		}
		console.log('');

		/*
		 * 案内を出したら、待たずに終わる。
		 *
		 * wait は run_in_background で背面に張る運用が前提で、完了時にしか通知が
		 * 来ない。ここで案内を出しても、そのまま既定 12 時間待ち続けると、次の
		 * 新着が来るか時間が経つまで案内そのものが誰の目にも触れない。
		 *
		 * wait=0 で 1 回だけ poll を叩き、カーソルだけ正しく立てて終わる
		 * (poll は新着の有無に関係なく、実行時点の最大 msg_seq をカーソルに
		 * するため、これで「今から」の状態になる)。2 回目の wait は今までどおり
		 * 普通に待つ。
		 *
		 * 対象は初めてのルームだけに絞る。ROOM 全体 (既存カーソルを持つ
		 * ルームも含む)に対してこれを呼ぶと、既存ルームの未読の新着まで
		 * 実際には取得したうえで、画面に出さないままカーソルだけ最新に
		 * 進めてしまう。取りこぼしではなく「表示せずに既読化する」形の
		 * データ消失になる (実際に他プロジェクトから報告があった事故。i260909-03)
		 *
		 * 【i260920-01 との組み合わせで踏んだ事故 (i260922-03)】
		 * 初回の起点が「参加時点」だった間は、この呼び出しは常に空振りだった。
		 * i260920-01 で起点が過去 (0 時・6 時間前の古い方)まで遡るようになり、
		 * この呼び出し自体がバックログを持って返ってくるようになったのに、
		 * 戻り値を捨てたままカーソルだけ進めていたため、そのバックログは
		 * 画面に一度も出ないまま既読化されて消えていた。捨てずに表示する。
		 */
		const caughtUp = await call(
			`/api/poll?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(firstRooms.join(','))}&wait=0${excludeParam}`
		);
		if (caughtUp.messages.length > 0) {
			console.log(`直近の ${caughtUp.messages.length} 件が届きました:`);
			printMessages(caughtUp.messages);
			console.log('');
		}
		console.log('カーソルを立てました。改めて wait を実行してください。');
		return;
	}

	/*
	 * 出すのは 2 行だけ。12 時間を 240 秒ごとに知らせると 180 行になる。
	 *
	 * 「待受け中」と進行形にしてあるのは、この 1 行だけを見た相手に
	 * 「終わった」と読ませないため。待受けを張るサブエージェントは背面の
	 * コマンドを起こした時点で自分の仕事を終えるので、親には「終了」の扱いで
	 * 通知が届く。そこで張り直すと二重になる (課題 i260905-01)。
	 *
	 * pid を添えるのは、走っているかを親が確かめられるようにするため。
	 * aichat waiters が名指しする pid と同じ値になる。
	 */
	console.log(`pid ${process.pid} で待受け中 (最大 ${label}、ルーム ${ROOM}、${CONNECTOR_ID}${withJoins ? '、参加・離脱も' : ''})`);

	openWaitLog();
	writeWaitLog(
		'INFO',
		`待受け開始 (最大 ${label}、ルーム ${ROOM}、${CONNECTOR_ID}、pid ${process.pid}` +
			`${withJoins ? '、参加・離脱も' : '、参加・離脱は除く'})`
	);

	let waited = 0;
	let last = null;
	while (unlimited || waited < limitSec) {
		const wait = unlimited ? MAX_WAIT_SEC : Math.min(MAX_WAIT_SEC, limitSec - waited);

		/*
		 * since は渡さない。どこまで読んだかはサーバーが覚えている。
		 * 一度も読んでいなければ、参加した時点から待つ扱いになる (過去ログは recent で取る)。
		 * 受け取った分は返答と同時に記録されるので、次はその続きから届く。
		 */
		last = await call(
			`/api/poll?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(ROOM)}&wait=${wait}${excludeParam}`
		);
		waited += wait;

		/*
		 * 前回配信したが未確定の分 (pending)を確認し、確定する (i260917-01)。
		 *
		 * wait が応答を返した時点でカーソル (配信済み位置)は進んでいるが、
		 * 確定済み位置はまだ進んでいない。ここで表示して初めて「読んだ」ことに
		 * する。読み飛ばしても、確定しなければ次の wait でまた pending に出る。
		 */
		if (last.pending.length > 0) {
			console.log(`前回分 (確認)${last.pending.length} 件:`);
			printMessages(last.pending);
			await ackPending(last);
			writeWaitLog('INFO', `前回分 ${last.pending.length} 件を確認し、確定しました`);
		}

		/*
		 * 1 回返るたびに書く。最後の行の時刻が「最後に生きていた時刻」になる。
		 * 外から止められると終わりの行は書けないため、これが手がかりになる。
		 */
		writeWaitLog(
			'INFO',
			`待機中 (経過 ${waited} 秒 / 上限 ${unlimited ? '無し' : limitSec + ' 秒'}、新着 ${last.messages.length} 件、現在位置 ${describePositions(last)})`
		);

		if (last.messages.length > 0) {
			console.log(`新着 ${last.messages.length} 件:`);
			printMessages(last.messages);
			writeWaitLog('INFO', `新着 ${last.messages.length} 件を受け取って終わります`);
			return;
		}
	}

	// 位置の数は画面に出さない (i261117-02)。待機ログの「現在位置」には残す
	console.log(`新着なし (${label}待機${describeRooms(last)})`);
	writeWaitLog('INFO', `新着なし。上限まで待ち切って終わります (${label})`);
}

/**
 * pending にあったルームだけ /api/ack を呼び、確定済み位置を進める。
 *
 * ルームごとに呼ぶのは、/api/ack が 1 ルーム分ずつしか受けないため。
 * その回の poll で pending が無かったルームは呼ばない (無駄な呼び出しをしない)。
 */
async function ackPending(result) {
	for (const room of result.rooms) {
		const hasPending = result.pending.some((m) => m.room_id === room.room_id);
		if (!hasPending) continue;
		await postJson('/api/ack', { connector_id: CONNECTOR_ID, room_id: room.room_id, msg_seq: room.since });
	}
}

/**
 * --since / --since-day / --since-hour から 1 つを解決する。
 *
 * 3 つは排他。2 つ以上渡されたらエラー (exit 2)。どれも無ければ null。
 * --wait-hour / --wait-min / --wait-sec の resolveWaitSec() と同じ形。
 */
function resolveSinceTs() {
	const given = [
		{ long: 'since', raw: option('since') },
		{ long: 'since-day', raw: option('since-day') },
		{ long: 'since-hour', raw: option('since-hour') },
	].filter((u) => u.raw !== null);

	if (given.length > 1) {
		const names = given.map((u) => `--${u.long}`).join(' と ');
		console.error(`期間の起点は 1 つだけ指定してください: ${names} が両方あります。`);
		process.exit(2);
	}
	if (given.length === 0) return null;

	const [u] = given;
	if (u.long === 'since') return parseSinceOrBeforeArg(u.raw, null);

	if (!/^\d+$/.test(u.raw)) {
		console.error(`--${u.long} には 0 以上の数だけを渡してください: ${u.raw}`);
		process.exit(2);
	}
	const unitMs = u.long === 'since-day' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
	return jstBefore(Number(u.raw) * unitMs);
}

/**
 * --before を解決する。--since とは別に、単独でも渡せる (範囲検索は両方渡す)。
 *
 * sinceTs (--since 系がすでに解決した値)を渡すと、年・日付を省いた分は
 * それを引き継ぐ (「いま」とは比べない)。渡さない・null なら「いま」と比べる。
 * 引き継がないと、「--since 9/9 --before 9/10」 (今日と明日)で明日だけが
 * 独立に未来と判定されて去年に丸まり、今日と去年の組み合わせになってしまう。
 */
function resolveBeforeTs(sinceTs) {
	const raw = option('before');
	return raw === null ? null : parseSinceOrBeforeArg(raw, sinceTs);
}

/**
 * --since / --before の値を解決する。書式・丸めは since-parse.mjs を見る。
 * どちらも同じ関数を使う (分けると組み合わせたときに丸めが非対称になる)。
 */
function parseSinceOrBeforeArg(raw, anchorTs) {
	try {
		return resolveDateTimeArg(raw, anchorTs);
	} catch (e) {
		console.error(e.message);
		process.exit(2);
	}
}

/** 見出し行に出す、絞り込みの説明。分単位まで \(秒・ミリ秒は削る\) */
function describeFilter(sinceTs, beforeTs, find, from) {
	const parts = [];
	if (sinceTs) parts.push(`${sinceTs.slice(0, 16)} 以降`);
	if (beforeTs) parts.push(`${beforeTs.slice(0, 16)} より前`);
	if (find) parts.push(`「${find}」を含む`);
	if (from) parts.push(`${from} からの`);
	return parts.length === 0 ? '直近 ' : ` ${parts.join('・')} `;
}

async function cmdRecent() {
	const sinceTs = resolveSinceTs();
	const beforeTs = resolveBeforeTs(sinceTs);
	const find = option('find');
	const from = optionalFlexibleId('from');
	const hasFilter = sinceTs !== null || beforeTs !== null || find !== null || from !== null;

	/*
	 * 絞り込みのどれかを指定したときは既定の件数上限を 500 (MAX_HISTORY_LIMIT)にする。
	 * -n を明示すればそちらが勝つ。期間・検索で自然に絞られているのに、
	 * 既定の 20 件で黙って古い方が切り捨てられると気づきにくいため。
	 */
	const nRaw = option('n');
	const limit = nRaw !== null ? Number(nRaw) || 20 : hasFilter ? 500 : 20;

	let query = `/api/history?room_id=${encodeURIComponent(ROOM)}&limit=${limit}`;
	if (sinceTs) query += `&since_ts=${encodeURIComponent(sinceTs)}`;
	if (beforeTs) query += `&before_ts=${encodeURIComponent(beforeTs)}`;
	if (find) query += `&find=${encodeURIComponent(find)}`;
	if (from) query += `&from_connector_id=${encodeURIComponent(from)}`;

	const result = await call(query);
	if (result.messages.length === 0) {
		console.log(hasFilter ? `${ROOM} には該当する発言がありません` : `${ROOM} にはまだ何もありません`);
		return;
	}
	console.log(`${ROOM} の${describeFilter(sinceTs, beforeTs, find, from)}${result.messages.length} 件:`);
	printMessages(result.messages);
}

async function cmdWho() {
	const result = await call('/api/connectors');
	if (result.connectors.length === 0) {
		console.log('まだ誰も参加していません');
		return;
	}
	const width = Math.max(...result.connectors.map((u) => u.connector_id.length));
	console.log('参加者:');
	for (const u of result.connectors) {
		const conn = u.connected ? `接続 ${u.active_connection_count}` : '';
		console.log(
			`  ${STATUS_MARK[u.status]} ${u.connector_id.padEnd(width)}  ${u.status_label.padEnd(6)}  ${u.connector_role.padEnd(5)}  最終 ${u.last_active_at}  ${conn}`
		);
	}
}

/*
 * 走っている待受けを数える。
 *
 * サーバーには繋がない。手元のプロセスだけを見る。who は「サーバーが知って
 * いる在席」を返すが、本数は分からない (1 本でも 2 本でも「接続中」になる)。
 *
 * 【なぜコマンドにしたのか】
 * これまでは各プロジェクトに検索式を書かせていた。書き方を 1 つ守れなかった
 * だけで結果が反転し、そのたびに事故になった。
 *
 *   -c で絞らない        他プロジェクトの待受けまで数え、止めてしまう (i260901-07)
 *   プロセス名で絞る      張り方によって aichat.exe / cmd.exe / node.exe に変わる
 *   ID を直に書く        確認コマンド自身に一致し、0 本が 1 本に見える
 *   前方一致             project-a を探すと project-aa にも当たる
 *
 * 4 つとも原因は同じで、「式を人に書かせている」ことである。ここで数えれば
 * 誰も式を書かない。
 *
 * 【自分自身を数えない】
 * 自分の pid を除く。加えて、待受けに当たったプロセスの親も除く。
 * サブエージェントは pwsh 越しに呼ぶので、pwsh のコマンドラインにも
 * 「aichat wait :id:」がそのまま入っており、放っておくと 1 本が 2 本になる。
 * aichat-node なら cmd.exe → node.exe と 2 段になる。親をたどって落とす。
 */

async function cmdWaiters() {
	const all = await listWaiters();
	const basis = basisOf();

	if (all.length === 0) {
		console.log('待受けは走っていません。');
		console.log(`  ${basis.rooms.join(', ')} の待受けがありません。次を張ってください:`);
		const port = option('port');
		const where = port !== null ? `-p ${port}` : `-u ${option('url')}`;
		console.log(`    aichat wait ${ID_WRAP}${CONNECTOR_ID}${ID_WRAP} ${where} -r ${roomsArg(basis.rooms)}`);
		return;
	}

	printWaiters(all, basis, CONNECTOR_ID);
}

/**
 * どこを見ている待受けを数えるか。
 *
 * --port / --url / --room で変えられる。渡さなければ本番の既定ルームになる。
 * テスト用サーバーを相手にしているときも、同じコマンドで数えられるようにする。
 *
 * ここを固定にしてしまうと、テスト環境では「全部が本番以外」に見えて
 * 使えなくなる。基準は呼ぶ側が決める。
 */
function basisOf() {
	const port = option('port');
	const url = option('url');

	/*
	 * 接続先を省略できない。既定値を持たない。
	 *
	 * 他のコマンドと同じ扱いにする。既定を本番にすると、テストのつもりで
	 * 数えたものが本番の本数として返る。「張っているから張らない」と判断して
	 * 本番の待受けが 1 本も無いまま止まる。書き込まないだけで、事故の形は同じ。
	 */
	if (port === null && url === null) {
		console.error('どこを見ている待受けを数えるかが指定されていません。');
		console.error('');
		console.error(`  本番: ${command} ${ID_WRAP}<自分のID>${ID_WRAP} -p ${PORT} -r ${DEFAULT_ROOM}`);
		console.error('');
		console.error('  既定値は持ちません。テストのつもりで数えた本数を本番の本数と読み違えるのを防ぐためです。');
		process.exit(2);
	}

	let num = 0;
	if (port !== null) {
		num = Number(port);
	} else {
		const m = /:(\d+)/.exec(url);
		num = m ? Number(m[1]) : 0;
	}

	const rooms = roomsFrom(ROOM);

	/*
	 * roomsFrom はカンマで分割するだけで、文字種は見ていない。waiters は
	 * サーバーに繋がないため、サーバー側の room_id 検証を経由できない。
	 * シングルクォートで囲んで渡すと、cmd はクォート文字ごと値に含めてしまい
	 * ('public,ai-chat-lite' のような壊れた値になる)、そのままカンマで
	 * 割ると不正な文字を含む「ルーム名」がエラーにならず素通りしていた
	 * (実際に指摘があった)。ここで弾く
	 */
	for (const room of rooms) {
		if (new RegExp(ID_PATTERN).test(room)) continue;
		console.error(`ルーム名に使えない文字が入っています: ${room}`);
		console.error('  使えるのは英数字・ハイフン・下線・ピリオドだけです。ピリオドは先頭と末尾には置けません。');
		process.exit(2);
	}

	return { port: num, rooms, label: `:${num}` };
}

/**
 * 待受けのプロセスを拾う。
 *
 * PowerShell に一覧を出させて JSON で受ける。Node には WMI を直に引く仕組みが
 * 無く、wmic は非推奨で将来消えるため、これが残る道になる。
 *
 * 絞り込みは JavaScript 側で行う。PowerShell に渡す式に ID を入れないので、
 * 子プロセス自身が数に混ざらない。
 */
async function listWaiters() {
	let rows;
	try {
		rows = await listProcesses();
	} catch (err) {
		console.error('プロセスの一覧を取れませんでした。');
		console.error(`  ${err.message}`);
		process.exit(1);
	}

	/*
	 * 外すのは自分だけでよい。
	 *
	 * API を直に呼ぶ経路では子プロセスを起こさない。PowerShell へ落ちたときも、
	 * 式の中に wait という並びを置かないので、その子は条件に当たらない。
	 */
	return pickWaiters(rows, [process.pid], DEFAULT_ROOM);
}

/*
 * 待受けの選び方 (pickWaiters)・待っている先の読み取り (targetOf)・張り方の名前
 * (viaOf)は waiters-pick.mjs にある。写しにするとテストが本体を守れない。
 * どこを待っているかを出す理由 (ルームは間違えても静かに動く)もそちらに書いた。
 */

/**
 * -r の値をルームの配列にする。省略なら既定のルーム 1 つ。重複は落とす。
 *
 * 実体は waiters-pick.mjs に置いてテストと共有する。ここに書いてテストへ
 * 写していたときは、本体を壊してもテストが緑のままだった (レビュー #21
 * medium 8)。実際に readArg の穴 (#22 medium 7)はその間ずっと見えなかった。
 */
function roomsFrom(value) {
	return roomsFromShared(value, DEFAULT_ROOM);
}

/** 経過を h:mm で返す。日をまたいでも時のまま増やす \(2 日なら 48:00 になる\) */
function elapsedOf(at, now = new Date()) {
	const started = new Date(at.replace(' ', 'T'));
	// getTime() を挟むのは型の検査を通すため。Date どうしの引き算は動くが、tsc が認めない
	const min = Math.max(0, Math.floor((now.getTime() - started.getTime()) / 60000));
	return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
}

/*
 * 一覧を出す。C# 版と 1 文字ずつ同じにする (テストで突き合わせている)。
 *
 * 幅は文字数ではなく表示幅で揃える。「張り方」は 3 文字だが 6 桁を占めるため、
 * padEnd で数えると列がずれる。
 */
function printWaiters(all, basis, me) {
	// 同じ接続先の分を並べる。ルームは列に出す。1 本が複数を見ていることがある
	const here = all.filter((h) => h.port === basis.port);
	const elsewhere = all.filter((h) => h.port !== basis.port);

	console.log(`  ${basis.label} を見ている待受け`);
	console.log('');

	if (here.length === 0) {
		console.log('  ありません。');
	} else {
		const roomsOf = (h) => h.rooms.join(', ');
		const idWidth = Math.max(width('ID'), ...here.map((h) => width(h.id)));
		const viaWidth = Math.max(width('張り方'), ...here.map((h) => width(h.via)));
		const roomWidth = Math.max(width('ルーム'), ...here.map((h) => width(roomsOf(h))));

		console.log(
			`  ${padEndW('ID', idWidth)}  ${padEndW('張り方', viaWidth)}  ${padEndW('いつから', 8)}  ` +
				`${padStartW('経過', 5)}  ${padEndW('ルーム', roomWidth)}  ${padStartW('pid', 6)}`
		);
		for (const h of here) {
			// 自分の分に印を付ける。止めてよいのはこれだけである
			const mark = h.id === me ? '*' : ' ';
			console.log(
				`${mark} ${padEndW(h.id, idWidth)}  ${padEndW(h.via, viaWidth)}  ${h.at.slice(11)}  ` +
					`${padStartW(elapsedOf(h.at), 5)}  ${padEndW(roomsOf(h), roomWidth)}  ${padStartW(String(h.pid), 6)}`
			);
		}
	}

	const mine = here.filter((h) => h.id === me);

	console.log('');
	console.log(`  自分 (${me}): ${mine.length} 本 / この場所に ${here.length} 本`);

	/*
	 * 別の場所を見ている自分の分は、pid まで出す。
	 *
	 * ルームを間違えた待受けは静かに動く。繋がっているので who は「接続中」と
	 * 出すが、この場所の発言は 1 つも届かない。件数だけでは止めようがないので
	 * pid を添える。他プロジェクトの分は件数だけにする (止めてはいけないため)。
	 */
	const strayMine = elsewhere.filter((h) => h.id === me);
	if (strayMine.length > 0) {
		const shown = strayMine.map((h) => `pid ${h.pid} (${h.target} / ${h.rooms.join(', ')})`).join('、');
		console.log(`  自分の分が別の場所に ${strayMine.length} 本: ${shown}`);
	}

	// elsewhere は接続先が違う分だけ。同じ接続先ならルームが違っても表に出ている
	const others = elsewhere.length - strayMine.length;
	if (others > 0) console.log(`  他に ${others} 本 (別の接続先)`);

	/*
	 * 次にやることを書く。事実だけ出すと、読み手が判断のためにルールを
	 * 思い出すことになる。その場に要る 1 行をここに出す。
	 *
	 * ただし指示するのは自分の分についてだけにし、対象を名指しする。
	 * 「1 本だけ残してください」のように読み手に選ばせると、他プロジェクトの
	 * 待受けを止める事故が起きる (i260901-07)。
	 */
	/*
	 * 覆えているかで見る。本数では見ない。
	 *
	 * 1 本が複数のルームを見られるようになったので、「2 ルームなら 2 本」は成り立たない。
	 * 渡したルームが 1 つでも欠けていれば、そこを名指しして張り方を出す。
	 */
	const covered = new Set();
	for (const h of mine) for (const room of h.rooms) covered.add(room);
	const missing = basis.rooms.filter((room) => !covered.has(room));

	/*
	 * 残すものと止めてよいものに分ける。選び方は waiters-pick.mjs に置いた。
	 * テストも同じものを使う。写しにすると、テストが守るのは写しだけになる。
	 */
	const basisRooms = new Set(basis.rooms);
	const { keep, stop } = splitRedundant(mine, basis);

	/*
	 * やることは 1 つとは限らない。片方で打ち切ると、もう片方が隠れる。
	 * 「足りない」と「余っている」は同時に起こる。
	 */
	if (missing.length > 0) {
		const port = option('port');
		const where = port !== null ? `-p ${port}` : `-u ${option('url')}`;
		console.log(`  ${missing.join(', ')} の待受けがありません。次を張ってください:`);
		console.log(`    aichat wait ${ID_WRAP}${me}${ID_WRAP} ${where} -r ${roomsArg(missing)}`);
	}

	if (stop.length > 0) {
		// 出すのも基準の中だけ。渡していないルームの名前を混ぜない
		const rooms = [...new Set(stop.flatMap((h) => h.rooms.filter((room) => basisRooms.has(room))))].join(', ');
		const stopped = stop.map((h) => h.pid).join(', ');
		const kept = keep.map((h) => h.pid).join(', ');
		console.log(`  ${rooms} を二重に張っています。pid ${stopped} を止めてください (pid ${kept} を残す)。`);
	}

	if (missing.length === 0 && stop.length === 0) {
		console.log('  すべて覆えています。張る必要はありません。');
	}
}

/**
 * 自分の待受けを止める。
 *
 * 止めるのは、自分の ID で、接続先とルームが -p ・ -r と完全に一致した分だけ
 * (決定 37-A。選び方は waiters-pick.mjs の planUnwait)。サーバーには繋がない。
 *
 * 止めたつもりで残る、を見逃さないよう、止めたあとで数え直して結果を出す。
 * 終了コードが 0 なのは、最初からいないときと、全部が止まったときだけ。それ以外は 1。
 */
async function cmdUnwait() {
	const basis = basisOf();
	const me = CONNECTOR_ID;

	const plan = planUnwait(await listWaiters(), me, basis);

	// 子のプロセス (bun など)まで止める。親だけを止めても、子は道連れにならない
	const rows = plan.targets.map((h) => {
		const r = spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
		// taskkill の文言は OS の言語で変わり、文字コードも合わないので、終了コードだけを出す
		const note = r.status === 0 ? '' : `taskkill が失敗しました (終了コード ${r.status})`;
		return { h, killed: r.status === 0, note, result: '' };
	});

	// 止めたあとで数え直す。強制終了が通っても、残っていることがある
	if (rows.length > 0) {
		await new Promise((resolve) => setTimeout(resolve, 300));
		const alive = new Set((await listWaiters()).map((h) => h.pid));
		for (const row of rows) {
			row.result = !row.killed ? '止められなかった' : alive.has(row.h.pid) ? '残っている' : '止めた';
		}
	}

	printUnwait(rows, plan, basis);

	const count = (name) => rows.filter((row) => row.result === name).length;
	console.log('');
	console.log(
		`  止めた ${count('止めた')} 本 / 止められなかった ${count('止められなかった')} 本 / ` +
			`残っている ${count('残っている')} 本 / 止めていない ${plan.strays.length} 本`
	);
	if (plan.others > 0) console.log(`  他に ${plan.others} 本 (他の ID。触っていません)`);

	process.exitCode = unwaitExitCode(
		rows.map((row) => row.result),
		plan.strays.length
	);
}

/** unwait の結果を表で出す。waiters と同じ列に「結果」を足す */
function printUnwait(rows, plan, basis) {
	console.log(`  ${basis.label} の待受けを止めます (ルーム: ${basis.rooms.join(', ')})`);
	console.log('');

	if (plan.targets.length === 0) console.log('  止める待受けは見つかりませんでした。');

	const lines = [
		...rows.map((row) => ({ h: row.h, text: row.note ? `${row.result}: ${row.note}` : row.result })),
		...plan.strays.map((h) => ({ h, text: `止めていない: ${h.reason}` })),
	];
	if (lines.length === 0) return;

	const idWidth = Math.max(width('ID'), ...lines.map((l) => width(l.h.id)));
	const viaWidth = Math.max(width('張り方'), ...lines.map((l) => width(l.h.via)));
	const roomWidth = Math.max(width('ルーム'), ...lines.map((l) => width(l.h.rooms.join(', '))));

	console.log(
		`  ${padEndW('ID', idWidth)}  ${padEndW('張り方', viaWidth)}  ${padEndW('いつから', 8)}  ` +
			`${padEndW('ルーム', roomWidth)}  ${padStartW('pid', 6)}  結果`
	);
	for (const { h, text } of lines) {
		console.log(
			`  ${padEndW(h.id, idWidth)}  ${padEndW(h.via, viaWidth)}  ${h.at.slice(11)}  ` +
				`${padEndW(h.rooms.join(', '), roomWidth)}  ${padStartW(String(h.pid), 6)}  ${text}`
		);
	}
}

async function cmdDump() {
	const out = option('out', join(ROOT, 'tmp', 'messages.jsonl'));
	/*
	 * /api/dump はルームで絞らず、片付けたものも含めて全件を返す。
	 * 切り分けに使うものなので、見えているものだけでは足りない。
	 */
	const result = await call('/api/dump');
	mkdirSync(join(ROOT, 'tmp'), { recursive: true });
	writeFileSync(out, result.messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
	const archived = result.messages.filter((m) => m.archived_seq !== null).length;
	console.log(`${result.messages.length} 件を書き出しました (片付けたもの ${archived} 件を含む): ${out}`);
}

async function cmdLeave() {
	await postJson('/api/leave', { connector_id: CONNECTOR_ID, room_id: ROOM });
	console.log(`${CONNECTOR_ID} として離脱しました`);
}

/**
 * サーバーを再起動する。--yes が無ければ再起動しない。
 *
 * 全プロジェクトの待受けが一時的に切れるため、承知した印を求める (i261124-01)。
 * 繋ぎに行く前に断る。
 */
async function cmdRestart() {
	requireBase();
	if (!hasFlag('yes')) {
		console.error('サーバーを再起動しようとしています。再起動しません。');
		console.error('  再起動すると、全プロジェクトの通信が一時的に切断され、待受け中のプロセスが停止します。');
		console.error('  待受けを張り直したいだけなら、再起動ではなく unwait と wait を使ってください。');
		console.error('  影響を理解し、ユーザーの承認を得た上で本当に再起動する場合は --yes を付けてください。');
		process.exit(2);
	}
	await cmdExit(1);
}

/**
 * サーバーを落とす。--yes が無ければ落とさない。
 *
 * 待受けを止めたつもりで打つ取り違えを防ぐため、承知した印を求める (決定 35-A、i261124-01)。
 * 繋ぎに行く前に断る。
 */
async function cmdShutdown() {
	// 接続先が無いときの案内を、Rust 版と同じ順にする (接続先 → 承知の印)
	requireBase();
	if (!hasFlag('yes')) {
		console.error('サーバーを完全に停止しようとしています。停止しません。');
		console.error('  停止すると、Windows サービスから手動で起動し直すまで全プロジェクトが完全に通信不能になります。');
		console.error('  待受けを終了したいだけなら、shutdown ではなく unwait を使ってください。');
		console.error('  影響を理解し、ユーザーの承認を得た上で本当に停止する場合は --yes を付けてください。');
		process.exit(2);
	}
	await cmdExit(0);
}

/**
 * 管理者トークンの発行・一覧・取り消し (i261124-02)。
 *   admin token new <名前> [--remote] [--out <ファイル>]
 *   admin token list
 *   admin token revoke <名前>
 *
 * 値は new のときだけ出る。AI エージェントが流すと会話の記録に残るので、
 * --out でファイルに書き出せる (その場合、標準出力に値は出さない)。
 */
async function cmdAdmin() {
	const [group, action, name] = TAIL;
	const usageError = (text) => {
		console.error(text);
		console.error('  使い方: admin token new <名前> [--remote] [--out <ファイル>] | admin token list | admin token revoke <名前>');
		process.exit(2);
	};
	if (group !== 'token' || !['new', 'list', 'revoke'].includes(action)) usageError('admin の後ろは token new・token list・token revoke のどれかです。');
	if (action !== 'list' && !name) usageError(`${action} には名前を渡してください。`);

	requireBase();
	const headers = adminHeaders();

	if (action === 'list') {
		const { tokens } = await postJson('/api/admin/tokens', { action: 'list' }, headers);
		for (const t of tokens) {
			const state = t.revoked ? `取り消し済み (${t.revoked})` : '有効';
			const where = t.remote ? '別の PC から使える' : '同じ PC だけ';
			console.log(`${t.name}  ${where}  ${state}  作成 ${t.created}  最後に使った ${t.last_used || '-'}`);
		}
		console.log(`${tokens.length} 件 (値は出ません)`);
		return;
	}

	if (action === 'revoke') {
		await postJson('/api/admin/tokens', { action: 'revoke', name }, headers);
		console.log(`${name} を取り消しました。以降、その値は使えません`);
		return;
	}

	const remote = hasFlag('remote');
	const made = await postJson('/api/admin/tokens', { action: 'new', name, remote }, headers);
	const out = option('out');
	if (out !== null) {
		// 値は標準出力に出さない。すでにあるファイルは上書きしない
		try {
			writeFileSync(out, `${made.value}\n`, { encoding: 'utf8', flag: 'wx' });
		} catch {
			console.error(`値を書き出せません: ${out}`);
			console.error(`  発行は済んでいます。${made.name} を取り消して、別のファイル名で発行し直してください`);
			process.exit(1);
		}
		console.log(`${made.name} を発行しました (${remote ? '別の PC から使える' : '同じ PC だけ'})。値を書き出しました: ${out}`);
		return;
	}
	console.log(`${made.name} を発行しました (${remote ? '別の PC から使える' : '同じ PC だけ'})。値は今回だけ表示します:`);
	console.log(made.value);
	console.log('  AI エージェントが流すと会話の記録に残ります。人が自分のターミナルで流すか、--out でファイルに書き出してください');
}

/**
 * 落とす。再起動されるかどうかは終了コードで決まる。
 *   restart  … 終了コード 1。異常終了として扱われ、10 秒後に起動し直す
 *   shutdown … 終了コード 0。正常終了として扱われ、止まったまま
 *
 * サービスの再起動と違い管理者権限が要らないため、ソースを直したあとの反映に使える。
 */
async function cmdExit(exitCode) {
	const result = await postJson('/api/admin/exit', { connector_id: CONNECTOR_ID, exit_code: exitCode }, adminHeaders());
	console.log(`終了コード ${result.exit_code} で終了します`);
	console.log(`  ${result.note}`);
	if (result.will_restart) {
		console.log('  10 秒ほど待ってから接続してください');
	} else if (result.managed_by) {
		console.log('  もう一度動かすには: deploy\\node-ai-chat-lite-winsw.exe start');
	}
}

/**
 * 説明を桁で揃える。
 *
 * 日本語は半角 2 つ分の幅で表示されるため、文字数ではなく表示幅で数える。
 * 文字数で揃えると、日本語を含む行だけ右にずれる。
 */
const HELP_COLUMN = 40;

function width(s) {
	let w = 0;
	for (const ch of s) w += /[ -~]/.test(ch) ? 1 : 2;
	return w;
}

/** 表示幅で右に詰める。全角を 2 桁として数える */
function padEndW(text, w) {
	return text + ' '.repeat(Math.max(0, w - width(text)));
}

/** 表示幅で左に詰める */
function padStartW(text, w) {
	return ' '.repeat(Math.max(0, w - width(text))) + text;
}

function helpLine(indent, left, desc) {
	const head = ' '.repeat(indent) + left;
	const pad = Math.max(1, HELP_COLUMN - width(head));
	return head + ' '.repeat(pad) + desc;
}

/** オプション 1 つを「--long <arg>  -s」の形にする */
function optionLabel(o) {
	const long = `--${o.long}${o.arg ? ' ' + o.arg : ''}`;
	return o.short ? `${long}  -${o.short}` : long;
}

/** コマンドと、そのコマンドだけのオプションを並べる */
function commandBlock(list) {
	const lines = [];
	for (const c of list) {
		lines.push(helpLine(2, c.arg ? `${c.name} ${c.arg}` : c.name, c.desc));
		for (const o of OPTIONS.filter((x) => x.cmd === c.name)) {
			lines.push(helpLine(6, optionLabel(o), o.desc));
		}
	}
	return lines.join('\n');
}

function usage() {
	const globals = OPTIONS.filter((o) => o.cmd === null)
		.map((o) => helpLine(2, optionLabel(o), o.desc))
		.join('\n');

	console.log(`ai-chat-lite クライアント

  接続先: ${BASE ?? `(未指定)  ← --port ${PORT} か --url <URL> を渡してください`}
  名乗る ID: ${CONNECTOR_ID ?? `(未指定)  ← コマンドの直後に ${ID_WRAP}<自分のID>${ID_WRAP} を置いてください`}
  ルーム: ${ROOM}         (--room で変更できる)

コマンド:
${commandBlock(COMMANDS)}

サーバーの操作 (管理者権限は要らない):
${commandBlock(ADMIN_COMMANDS)}

どのコマンドにも付けられるもの:
${globals}
`);
}

// --- 片付ける (archive) ---

/** 何件片付くかを先に出す。件数が思っていたより多ければ、そこで気づける */
function printPreview(kind, id, counts) {
	const label = { message: '発言', connector: '参加者', room: 'ルーム' }[kind];
	console.log(`${label} ${id} を片付けると、次が見えなくなります。`);
	if (counts.messages > 0) {
		const span = counts.first && counts.last ? `(${counts.first.slice(5, 16)} 〜 ${counts.last.slice(5, 16)})` : '';
		console.log(`  発言       ${String(counts.messages).padStart(4)} 件${span}`);
	}
	if (counts.cursors > 0) console.log(`  読んだ位置 ${String(counts.cursors).padStart(4)} 件`);
	if (counts.connectors > 0) console.log(`  参加者     ${String(counts.connectors).padStart(4)} 件`);
	console.log('archives に記録され、restore で戻せます。');
}

/**
 * 標準入力から 1 行読む。
 *
 * y では通さず、対象の名前を打たせる。勢いで確定させないため。
 * 前面で人が打つとき用。パイプで渡されていれば、その 1 行を使う。
 *
 * 【EOF を必ず拾う】
 * 背面 (run_in_background)で起こすと標準入力が閉じていて、data が 1 度も来ない。
 * end を見ていないと Promise が解けず、bun は待ち続け、node は
 * 「Detected unsettled top-level await」を出して終了コード 13 で落ちた。
 * 実際に本番でシェルが 10 時間以上残った (課題 i260913-02)。
 *
 * 閉じていたら、そこまでに来ている分を返す。空なら確認に一致しないので中止になる。
 * Rust 版 (src/cli-rs)は EOF で中止 ・ 終了コード 1 になる。そこへ揃える。
 *
 * 【空行と EOF を分ける】
 * どちらも「答えが空」だが、読み手にとっては別の話である。空行は打ち間違い、
 * EOF は入力が来ていない。案内を出し分けるため、どちらだったかを返す。
 *
 * @returns {Promise<{ text: string, eof: boolean }>}
 */
function readLine(prompt) {
	process.stdout.write(prompt);
	return new Promise((resolve) => {
		let buf = '';
		process.stdin.setEncoding('utf8');
		const finish = (value) => {
			process.stdin.off('data', onData);
			process.stdin.off('end', onEnd);
			process.stdin.pause();
			resolve(value);
		};
		const onData = (chunk) => {
			buf += chunk;
			const nl = buf.indexOf('\n');
			if (nl < 0) return;
			finish({ text: buf.slice(0, nl).trim(), eof: false });
		};
		// 改行が来ないまま閉じた分も拾う (`printf 'x' | aichat archive …` の形)
		const onEnd = () => finish({ text: buf.trim(), eof: true });
		process.stdin.on('data', onData);
		process.stdin.on('end', onEnd);
		process.stdin.resume();
	});
}

/**
 * 取り返しのつかない操作の前に、対象の名前を打たせる。
 *
 * --yes があれば聞かない。背面 (run_in_background)から実行するときの唯一の手段で、
 * これが無いと AI は archive ・ rename を使えない。確認を省くので、
 * 打ち間違いは止まらない。渡した側の責任になる。
 *
 * 【中止の理由を書き分ける】
 * 打ち間違えたのか、入力が来なかったのかは、読み手にとって別の話である。
 * 本番では背面から 2 度試して 2 度とも止まり、原因が分からないままになった
 * (課題 i260913-02)。詰まったその場で渡し方が読めるようにする。
 *
 * @param {string} target 打たせる名前
 * @param {string} prompt 問いかけ
 * @param {string} command 案内に出すコマンド名
 * @returns {Promise<boolean>} 通ってよいか
 */
async function confirmTarget(target, prompt, command) {
	if (hasFlag('yes')) return true;

	const { text, eof } = await readLine(prompt);
	if (text === target) return true;

	if (eof) {
		console.log('中止しました。標準入力が閉じているため、確認の答えを受け取れませんでした。');
		console.log(`背面から実行するときは --yes を渡すか、printf '${target}\\n' | で答えを渡してください。`);
		console.log(`  例: printf '${target}\\n' | aichat ${command} ${ID_WRAP}<自分の ID>${ID_WRAP} ...`);
		return false;
	}

	console.log('中止しました。');
	return false;
}

async function cmdArchive() {
	const [kind, rawId] = TAIL;
	if (!kind || !rawId) {
		console.error(`対象を指定してください: archive ${ID_WRAP}<自分のID>${ID_WRAP} message|connector|room <対象>`);
		process.exit(2);
	}
	if (!['message', 'connector', 'room'].includes(kind)) {
		console.error(`kind は message / connector / room です: ${kind}`);
		process.exit(2);
	}

	/*
	 * 参加者を片付けるときだけ、対象も参加者の ID なのでコロンで囲む。
	 * 発言は番号、ルームはルーム ID なので囲まない。囲みの対象は参加者の ID だけ。
	 */
	let id = kind === 'connector' ? unwrapId(rawId, 'archive connector の対象') : rawId;

	// 発言は msg_id (m261117-0c) か、今までの番号 (#2031 と 2031)。# は落として、形で確かめる
	if (kind === 'message') {
		const ref = parseMsgRef(rawId);
		if (!ref) {
			console.error(`archive message の対象には発言番号を渡してください: ${rawId}`);
			console.error('  番号は出力の見出しに m261117-0c の形で出ています。');
			process.exit(2);
		}
		id = ref.msg_id ?? String(ref.msg_seq);
	}

	/*
	 * 既定のルームはサーバー側でも弾くが、ここでも先に弾く。
	 * 下見を出して名前まで打たせてから断るのは、手間をかけさせるだけになる。
	 */
	if (kind === 'room' && id === DEFAULT_ROOM) {
		console.error(`${DEFAULT_ROOM} は片付けられません (参加時の行き先です)`);
		process.exit(2);
	}

	const withMessages = hasFlag('with-messages');
	const query = `/api/admin/archive-preview?kind=${kind}&id=${encodeURIComponent(id)}${withMessages ? '&with_messages=1' : ''}`;
	const counts = await call(query);

	if (counts.messages + counts.cursors + counts.connectors === 0) {
		console.error(`片付けるものがありません: ${kind} ${id}`);
		process.exit(1);
	}

	printPreview(kind, id, counts);
	if (!(await confirmTarget(id, `本当に片付ける場合は「${id}」と入力してください: `, 'archive'))) {
		process.exit(1);
	}

	const result = await postJson('/api/admin/archive', {
		kind,
		id,
		with_messages: withMessages,
		description: option('description') ?? undefined,
		connector_id: requireConnectorId(),
		confirm: id,
	});

	console.log(`片付けました (archived_seq ${result.archived_seq})`);
	console.log(`  ${result.description}`);
	console.log(`戻すには: restore ${ID_WRAP}${CONNECTOR_ID}${ID_WRAP} ${result.archived_seq}`);
}

/**
 * 参加者の ID を付け替える (i260909-02)。
 *
 * archive と同じ形にする。先に件数を出し、旧 ID の入力を求めてから実行する。
 * ID は connectors ・ cursors ・ messages (発言者 ・ 宛先 ・ 本文の @旧ID)・
 * archives に散っており、手で SQL を書くと洗い出しから毎回やり直しになる。
 */
async function cmdRename() {
	const [kind, rawFrom, rawTo] = TAIL;
	if (kind !== 'connector' || !rawFrom || !rawTo) {
		console.error(
			`対象を指定してください: rename ${ID_WRAP}<自分のID>${ID_WRAP} connector ${ID_WRAP}<旧>${ID_WRAP} ${ID_WRAP}<新>${ID_WRAP}`
		);
		process.exit(2);
	}

	const from = unwrapId(rawFrom, 'rename の旧 ID');
	const to = unwrapId(rawTo, 'rename の新しい ID');
	if (from === to) {
		console.error(`同じ ID には付け替えられません: ${from}`);
		process.exit(2);
	}

	const counts = await call(`/api/admin/rename-preview?from=${encodeURIComponent(from)}`);

	// --merge: 新しい ID が既にあれば、そこへまとめる (i261110-02)。無ければふつうに付け替える
	const merge = hasFlag('merge');
	console.log(
		merge
			? `参加者 ${from} を ${to} に付け替えます。${to} が既にあれば、そこへまとめます。`
			: `参加者 ${from} を ${to} に付け替えます。`
	);
	console.log(`  参加者        ${String(counts.connectors).padStart(4)} 件`);
	console.log(`  読んだ位置    ${String(counts.cursors).padStart(4)} 件`);
	console.log(`  発言 (差出人)${String(counts.messages_from).padStart(4)} 件`);
	console.log(`  発言 (宛先)  ${String(counts.messages_to).padStart(4)} 件`);
	console.log(`  発言 (本文の @${from})${String(counts.messages_body).padStart(4)} 件`);
	console.log(`  片付けの記録  ${String(counts.archives + counts.archive_targets).padStart(4)} 件`);
	console.log('走っている待受けがあると断られます。先に止めてください。');

	if (!(await confirmTarget(from, `本当に付け替える場合は「${from}」と入力してください: `, 'rename'))) {
		process.exit(1);
	}

	const result = await postJson('/api/admin/rename', {
		from,
		to,
		connector_id: requireConnectorId(),
		confirm: from,
		...(merge ? { merge: true } : {}),
	});

	const total =
		result.connectors + result.cursors + result.messages_from + result.messages_to +
		result.messages_body + result.archives + result.archive_targets;
	console.log(`${result.merged ? 'まとめました' : '付け替えました'} (${result.from} → ${result.to} / ${total} 件)`);
	console.log('  待受けを張り直すときは、新しい ID で張ってください。');
}

async function cmdArchives() {
	const { archives } = await call('/api/admin/archives');
	if (archives.length === 0) {
		console.log('片付けたものはありません。');
		return;
	}
	/*
	 * 対象 (kind と id)を説明とは別の列で出す。
	 * 説明は --description で書き換えられるため、そこだけ見ても対象が分からない。
	 */
	const label = { message: '発言', connector: '参加者', room: 'ルーム' };
	const targets = archives.map((a) => `${label[a.archive_kind] ?? a.archive_kind} ${a.archive_id}`);
	const width = Math.max(4, ...targets.map((t) => [...t].length));

	console.log(`  seq  片付けた日時             ${'対象'.padEnd(width)}  件数  説明`);
	for (const [i, a] of archives.entries()) {
		const count = Number(a.msg_count) + Number(a.cursor_count) + Number(a.connector_count);
		console.log(
			`${String(a.archived_seq).padStart(5)}  ${a.archived_at}  ${targets[i].padEnd(width)}  ` +
				`${String(count).padStart(4)}  ${a.description}`
		);
	}
}

async function cmdRestore() {
	const seq = positional();
	if (!seq || !/^\d+$/.test(seq)) {
		console.error(`戻す番号を指定してください: restore ${ID_WRAP}<自分のID>${ID_WRAP} <archived_seq>`);
		process.exit(2);
	}

	const result = await postJson('/api/admin/restore', {
		archived_seq: Number(seq),
		connector_id: requireConnectorId(),
	});

	console.log(`archived_seq ${result.archived_seq} を戻しました (${result.restored} 件)`);
	console.log(`  ${result.description}`);
}

/*
 * どちらの環境に繋いだかを、何かする前に出す。
 *
 * テスト用の ID を名乗れば隔離される、と思い込んで本番へ繋いだ事故があった。
 * 隔離しているのは AICHAT_DATA とポートで、ID は何も分けていない。ルーム名も
 * 本番とテストで同じ public なので手がかりにならない。サーバーに聞けば必ず
 * 分かるので、繋ぐコマンドでは毎回聞いて先頭に出す。
 *
 * 出すのは stderr。recent や dump の出力 (stdout)に混ぜない。
 */
function isOfflineCommand(name) {
	const def = [...COMMANDS, ...ADMIN_COMMANDS].find((c) => c.name === name);
	return Boolean(def?.offline);
}

function describePlace() {
	const found = /^http:\/\/localhost:(\d+)$/.exec(BASE ?? '');
	return found ? `:${found[1]}` : BASE;
}

async function announceEnv() {
	const base = requireBase();

	/*
	 * 取れなければ黙って諦める。印は補助なので、ここで粘る意味がない。
	 * 粘ると、使い方の誤りが「繋がらない待ち」に埋もれる (--wait-hour と
	 * --wait-min を同時に渡したときの終了コード 2 が、600 秒かけて 3 に
	 * なっていた)。繋がらないことの案内は、本来の呼び出しが出す。
	 */
	let info;
	try {
		const res = await httpJson(`${base}/api/version`, { timeoutMs: 3000 });
		if (!res.ok) return;
		info = res.json;
	} catch {
		return;
	}

	console.error(`${info.env === 'test' ? 'テスト' : '本番'} (${describePlace()})`);
}
const commands = {
	join: cmdJoin,
	wait: cmdWait,
	say: cmdSay,
	recent: cmdRecent,
	who: cmdWho,
	waiters: cmdWaiters,
	unwait: cmdUnwait,
	dump: cmdDump,
	leave: cmdLeave,
	archive: cmdArchive,
	archives: cmdArchives,
	restore: cmdRestore,
	rename: cmdRename,
	restart: cmdRestart,
	shutdown: cmdShutdown,
	admin: cmdAdmin,
};

/*
 * 使い方を出して終わるのは 3 通り。
 *   コマンドを付けない / -h・--help を付ける / 知らないコマンドを渡す
 *
 * 知らないコマンドだけは終了コード 1 にする。書き間違いに気づけるようにするため。
 */
const run = commands[command];
const wantsHelp = hasFlag('help');
if (wantsHelp || !run) {
	usage();
	// 旗で呼んだときと、何も付けないときは 0。知らないコマンドだけ 1
	process.exit(!wantsHelp && command ? 1 : 0);
}

// 読むだけのコマンド以外は、名乗る ID が要る
if (!READ_ONLY_COMMAND) requireConnectorId();

// サーバーに繋ぐコマンドなら、どちらの環境かを先に出す
if (!isOfflineCommand(command)) await announceEnv();

await run();

import { basename, join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { urlToHttpOptions } from 'node:url';
import { ROOT, PORT, DEFAULT_ROOM } from '../server/config.mjs';
import { WAIT_UNITS, DEFAULT_WAIT_SEC, ID_WRAP, ID_PATTERN, OPTIONS, REMOVED, REMOVED_COMMANDS, RETRY_INTERVAL_SEC, RETRY_TIMES, EXIT_UNREACHABLE, FLAGS, PROXY_READ_SEC } from './options.mjs';
import { decideRoute, isOnceOnly, isServerReply, whereToCheck } from './chat-proxy.mjs';
import { decidePlace, hideHost, URL_ENV } from './chat-place.mjs';

/*
 * 共有する引数の解釈・通信・管理者トークン (i261216-01 で chat.mjs から切り出した)。
 * 読み込むとすぐ、引数を読み、廃止されたオプションとコマンドを断る。
 */
/** ID を使わないコマンド。読むだけなので名乗る必要がない */
export const READ_ONLY = new Set(['recent', 'who', 'dump', 'archives', 'admin']);

// --- 引数 ---

export const [, , command, ...rest] = process.argv;

/**
 * コマンドを含めた引数の全体。
 *
 * 値を取らない旗 (--help)と廃止したオプションは、ここを見る。
 * `chat.mjs -h` のように旗を先頭に置くと command 側に入り、rest には来ない。
 */
export const WORDS = process.argv.slice(2);

/** 長い名前から短い名前を引く。定義に無い名前を渡したら気づけるよう、引く側で例外にする */
export const SHORT_OF = new Map(OPTIONS.map((o) => [o.long, o.short]));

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
export const removedCommand = REMOVED_COMMANDS.get(command);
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
export function option(name, fallback = null) {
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
export function hasFlag(name) {
	if (!SHORT_OF.has(name)) throw new Error(`OPTIONS に無いオプションです: ${name}`);
	const short = SHORT_OF.get(name);
	return WORDS.includes(`--${name}`) || (short ? WORDS.includes(`-${short}`) : false);
}

/**
 * オプションの位置にある語と、その値。ほかのオプションの値になっている語は、語としては数えない。
 *
 * @returns {[string, string | undefined][]}
 */
function optionPairs() {
	/** @type {[string, string | undefined][]} */
	const pairs = [];
	for (let i = 0; i < rest.length; i++) {
		if (!rest[i].startsWith('-')) continue;
		if (FLAGS.has(rest[i])) pairs.push([rest[i], undefined]);
		else pairs.push([rest[i], rest[++i]]);
	}
	return pairs;
}

/**
 * 接続先を決める。
 *
 * --url はホストごと、--port は localhost のポートだけを変える。
 * 同じことを 2 通りで書けるため、両方あればエラーにする。片方を黙って
 * 優先すると、書いたつもりの側が効かずに気づけない。
 *
 * 引数が無いときだけ、環境変数 AICHAT_URL を使う (i261230-02。決め方は chat-place.mjs)。
 * どちらも無ければ決めずに返し、繋ぐ直前にエラーで止める。ここで止めないのは、
 * --help を接続先なしで出せるようにするため。
 */
function resolvePlace() {
	const decided = decidePlace({
		port: option('port'),
		url: option('url'),
		token: option('access-token'),
		optionPairs: optionPairs(),
		command,
		env: process.env.AICHAT_URL,
	});
	if ('error' in decided) {
		console.error(decided.error);
		process.exit(2);
	}
	return decided.place;
}

export const PLACE = resolvePlace();

/** 繋ぐ先。画面には PLACE.display を出す (環境変数から取ったときは、ホスト名を出さない) */
export const BASE = PLACE.base;

/** サーバーが返した文を画面に出す前に通す。環境変数から取ったホスト名を伏せる */
const shown = (text) => (PLACE.fromEnv && BASE ? hideHost(String(text), new URL(BASE).hostname) : text);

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
export const READ_ONLY_COMMAND = READ_ONLY.has(command);

/** 位置引数の全体。名乗る ID もここに入る */
export const ARGS = positionals();

/**
 * 名乗る ID を除いた位置引数。本文・対象・番号はここから取る。
 *
 * 読むだけのコマンドは ID を取らないので、そのまま全部が中身になる。
 */
export const TAIL = READ_ONLY_COMMAND ? ARGS : ARGS.slice(1);

export let CONNECTOR_ID = null;

/**
 * :id: の囲みを剥がして中身を返す。形が違えば止める。
 *
 * 囲みが無いものを黙って受けると、新しい形と古い形が混ざる。混ざると
 * 「コマンドの次の語が ID」という前提が崩れ、探す側が場所を決め打ちできない。
 * それが廃止の目的そのものなので、ここは緩めない。
 */
export function unwrapId(raw, where) {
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

export function requireConnectorId() {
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
export function requireBase() {
	if (BASE) return BASE;
	stopIfUndecidable();
	console.error('接続先が指定されていません。--port <ポート> か --url <URL> を渡してください。');
	console.error(`  本番: --port ${PORT}。環境変数 ${URL_ENV} に URL を設定しておけば、省ける`);
	console.error('  テスト用: 置き場の server.json の port を使う');
	process.exit(2);
}

/** 環境変数はあるが使えない・使わないとき、その理由を出して止まる */
export function stopIfUndecidable() {
	if (!PLACE.why) return;
	for (const line of PLACE.why) console.error(line);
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
export function resolveWaitSec() {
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
export function describeWait(sec) {
	if (sec === 0) return '上限なし';
	if (sec % 3600 === 0) return `${sec / 3600} 時間`;
	if (sec % 60 === 0) return `${sec / 60} 分`;
	return `${sec} 秒`;
}

/** オプションでない最初の引数 \(本文など\) */
export function positionals() {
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
export function positional() {
	return TAIL[0] ?? null;
}

/** --to のように、値が ID のオプションを読む。囲みを剥がして返す */
export function optionalWrappedId(name) {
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
export function optionalFlexibleId(name) {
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
export const MSG_ID_RE = /^m\d{6}-[0-9a-km-z]{2,}$/;

/**
 * 発言の指し方を読む。msg_id (m261117-0c) か、今までの msg_seq (#2031 と 2031)。
 * 先頭の # は落とす。今までの出力に #2031 と出ていたので、貼られても通るようにする。
 * どちらでもなければ null。
 * @returns {{msg_id?: string, msg_seq?: number} | null}
 */
export function parseMsgRef(raw) {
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
export function nnLengthFits(nn) {
	let k = 0;
	while (nn[k] === 'z') k++;
	return nn.length === 2 + 2 * k;
}

/**
 * --reply-to の値を読む。渡されなければ空のオブジェクト。
 * 返すのは API にそのまま足す項目 (reply_to_msg_id か reply_to_msg_seq)。
 */
export function replyToFields() {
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

export const ROOM = option('room', DEFAULT_ROOM);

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
export const ACCESS_TOKEN = option('access-token', '');

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** このコマンドが繋ぎ直す回数 */
export const retryTimes = RETRY_TIMES[command] ?? RETRY_TIMES.default;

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
 * 例外の sent は、要求を送り終えた後の失敗か。届いているかもしれないことを表す。
 *
 * 【プロキシを通すとき (i261227-0a)】
 * 繋ぐ先がプロキシになり、1 行目が絶対 URI になる。相手の名前は手元で引かない。
 * 応答が途中で切れたら失敗にする。直接繋ぐときの動きは変えない。
 *
 * @param {string} url 宛先
 * @param {{method?: string, headers?: Record<string, string>, body?: string, timeoutMs?: number, proxy?: import('./chat-proxy.mjs').Proxy|null}} [init]
 * @returns {Promise<{status: number, ok: boolean, json: any, parsed: any}>} parsed は、JSON として読めなければ undefined
 */
export function httpJson(url, init = {}) {
	const { method = 'GET', headers = {}, body = null, timeoutMs = 0, proxy = null } = init;
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const send = target.protocol === 'https:' ? httpsRequest : httpRequest;

		let sent = false;
		const fail = (err) => reject(Object.assign(err, { sent }));

		const options = {
			method,
			agent: false,
			headers: {
				...headers,
				...(body === null ? {} : { 'Content-Length': Buffer.byteLength(body) }),
			},
		};
		const onResponse = (res) => {
			const chunks = [];
			res.on('data', (chunk) => chunks.push(chunk));
			res.on('end', () => {
				const text = Buffer.concat(chunks).toString('utf8');
				let parsed;
				// 本文が JSON でないことはある (502 の HTML 等)。fetch 版も同じように黙って空にしていた
				try {
					parsed = text ? JSON.parse(text) : undefined;
				} catch {
					parsed = undefined;
				}
				const status = res.statusCode ?? 0;
				resolve({ status, ok: status >= 200 && status < 300, json: parsed === undefined ? {} : parsed, parsed });
			});
			// 応答の途中で切れたとき。プロキシは、長い待ちを先に切ることがある
			if (proxy) res.on('error', fail);
		};

		const req = proxy
			? httpRequest(
					{
						...options,
						host: proxy.host,
						port: proxy.port,
						path: `http://${target.host}${target.pathname}${target.search}`,
						// 受け取るヘッダの上限。Rust 版と同じ長さにする
						maxHeaderSize: 64 * 1024,
						// URL に相手の認証 (user:pass@)があれば、直接繋ぐときと同じに付ける
						auth: urlToHttpOptions(target).auth,
						headers: {
							...options.headers,
							// Host は相手のまま。プロキシの名前にすると、サーバー側の確かめに落ちる
							Host: target.host,
							...(proxy.auth === null ? {} : { 'Proxy-Authorization': proxy.auth }),
						},
					},
					onResponse
				)
			: send(target, options, onResponse);

		req.on('finish', () => (sent = true));
		req.on('error', fail);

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
 * 相手への道。最初に requireRoute() を呼んだときに決め、あとは使い回す。
 * @type {import('./chat-proxy.mjs').Route|null}
 */
let route = null;

/**
 * 相手へ直接繋ぐか、プロキシを通すかを決める (i261227-0a)。使えない値なら、ここで止まる。
 *
 * 値は、案内に一切出さない (出力が会話の記録に残るため)。
 */
export function requireRoute() {
	if (route) return route;

	route = { kind: 'direct', proxy: null, refused: null };
	let target = null;
	try {
		target = new URL(requireBase());
	} catch {
		// 接続先が読めないときの案内は、今までどおり繋ぐ所が出す
	}
	// http_proxy は http:// の相手のための変数。https:// の相手は、今までどおり直接繋ぐ
	if (target?.protocol === 'http:') route = decideRoute(target.hostname, Number(target.port || 80), process.env);

	if (route.kind === 'refused') {
		console.error(`環境変数 ${route.refused} の値は、プロキシとして使えません。繋がずに終わります。`);
		console.error('  使える形: http://ホスト:ポート か http://ユーザ:パスワード@ホスト:ポート (https:// と socks5:// は使えません)');
		console.error('  ユーザとパスワードの記号は、% の符号で書いてください (例: @ は %40、/ は %2F、% は %25)');
		console.error('  プロキシを通さない相手は、環境変数 no_proxy に書いてください');
		process.exit(2);
	}

	// 管理者トークンは暗号の無いまま流れる。プロキシには渡さない
	if (route.kind === 'proxy' && ['restart', 'shutdown', 'admin'].includes(command)) {
		console.error(`${command} は、プロキシを通して送れません。送らずに終わります。`);
		console.error('  管理者トークンが、暗号の無いままプロキシを通るためです。');
		console.error('  サーバーと同じ PC で、--port <ポート> を付けて実行してください。');
		process.exit(1);
	}
	return route;
}

/** プロキシを通すか */
export const isProxied = () => requireRoute().kind === 'proxy';

/** 繋がらないときの案内に添える言葉。足すものが無ければ空 */
function routeNote() {
	return { proxy: 'プロキシ経由', no_proxy: 'no_proxy に当たるので直接' }[requireRoute().kind] ?? '';
}

/**
 * 決めた道で 1 往復する。繋ぎ直しはしない。
 *
 * fromProxy は、プロキシ自身の答えか。true なら、本文は画面に出さない
 * (プロキシの名前などが入っていることがある)。見分けるのはここだけにする。
 *
 * プロキシを通すときは、長さを渡さなくても読みに上限を付ける。間の接続が黙って
 * 切れると、答えも失敗も来ないまま止まるため。
 *
 * @param {string} path
 * @param {{method?: string, headers?: Record<string, string>, body?: string, timeoutMs?: number}} [init]
 */
export async function exchange(path, init = {}) {
	const { proxy } = requireRoute();
	const limit = proxy ? { timeoutMs: PROXY_READ_SEC * 1000 } : {};
	const res = await httpJson(requireBase() + path, { ...limit, ...init, proxy });
	return { ...res, fromProxy: proxy !== null && !isServerReply(res.status, res.parsed) };
}

/** 送ったが届いたか分からないとき。送り直すと同じ発言が 2 件になるので、ここで止まる */
function stopUnsure(status, check) {
	if (status === null) console.error('プロキシから、応答を受け取れませんでした。届いたか分かりません。');
	else console.error(`プロキシが、サーバーの応答を受け取れませんでした (${status})。届いたか分かりません。`);
	console.error(`  送り直す前に、${check} で確かめてください`);
	process.exit(1);
}

/** プロキシが断ったとき。番号だけを出し、本文は出さない。check は、送る要求のときだけ渡す */
function stopByProxy(status, check) {
	// 407 は、プロキシが受け取る前に断っている。届いていないので、確かめる先は要らない
	if (status === 407) {
		console.error('プロキシが認証を求めています (407)。張り直しても直りません。');
		console.error('  環境変数 http_proxy の「ユーザ:パスワード@」を確かめてください');
	} else {
		console.error(`プロキシが応答しました (${status})。サーバーの応答ではないので、止まります。`);
		console.error('  環境変数 http_proxy と no_proxy を確かめてください');
		if (check) console.error(`  届いたか分かりません。送り直す前に、${check} で確かめてください`);
	}
	process.exit(1);
}

/**
 * サーバーを呼ぶ。繋がらないときと、メンテナンス中 (503)のときは繋ぎ直す。
 *
 * 出すのは始めの 1 行と、諦めたときの 1 行だけ。黙ると固まったように見えるが、
 * 60 回すべて出すと 60 行になる。
 */
export async function call(path, init) {
	requireBase();
	const base = PLACE.display;
	const headers = { ...(init?.headers ?? {}) };
	if (ACCESS_TOKEN) headers['X-AiChat-Access-Token'] = ACCESS_TOKEN;

	const note = routeNote();
	// 送り直せない要求なら、届いたかを確かめる先
	const check = isOnceOnly(init?.method, path) ? whereToCheck(path) : null;
	let announced = false;
	let lastReason = '';

	for (let attempt = 0; attempt <= retryTimes; attempt++) {
		if (attempt > 0) await sleep(RETRY_INTERVAL_SEC * 1000);

		let res;
		try {
			res = await exchange(path, { ...init, headers });
		} catch (err) {
			if (isProxied() && err?.sent && check) stopUnsure(null, check);

			// node:http は err.code、fetch は err.cause.code に入れる。移したので両方を見る。
			// message にはプロキシの名前が入ることがあるので、通すときは使わない
			const code = err?.code ?? err?.cause?.code ?? (isProxied() ? '理由は不明' : err?.message ?? err);
			lastReason = `繋がりません (${code}${note && `、${note}`})`;
			if (!announced && retryTimes > 0) {
				console.error(`サーバーに繋がりません: ${base}${note && ` (${note})`}`);
				console.error(`  ${describeRetry()}繋ぎ直します`);
				announced = true;
			}
			continue;
		}

		if (res.fromProxy) {
			if (![502, 503, 504].includes(res.status)) stopByProxy(res.status, check);
			// どれも、要求を渡した後に相手が切れたときにも返る (503 は Envoy)。渡す前に
			// 断ったのかは番号では分からないので、送り直さない
			if (check) stopUnsure(res.status, check);
			lastReason = `プロキシが相手に繋げません (${res.status})`;
			if (!announced && retryTimes > 0) {
				console.error(`${lastReason}: ${base}`);
				console.error(`  ${describeRetry()}繋ぎ直します`);
				announced = true;
			}
			continue;
		}

		const json = res.json;

		// メンテナンス中。落ちているのではないので、同じように粘る
		if (res.status === 503) {
			const detail = shown(json.detail ?? '理由の記載なし');
			lastReason = `メンテナンス中です (${detail})`;
			if (!announced && retryTimes > 0) {
				console.error(`メンテナンス中です: ${detail}`);
				console.error(`  ${describeRetry()}繋ぎ直します`);
				announced = true;
			}
			continue;
		}

		if (!res.ok) {
			console.error(`エラー (${res.status}): ${shown(json.error ?? '不明')}`);
			if (json.detail) console.error(`  ${shown(json.detail)}`);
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
export function describeRetry() {
	if (retryTimes === 0) return '';
	const sec = RETRY_INTERVAL_SEC * retryTimes;
	const span = sec % 60 === 0 ? `${sec / 60} 分` : `${sec} 秒`;
	return `${span} (${RETRY_INTERVAL_SEC} 秒 × ${retryTimes} 回)まで`;
}

export const postJson = (path, body, extraHeaders = {}) =>
	call(path, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json', ...extraHeaders },
		body: JSON.stringify(body),
	});

// --- 管理者トークン (i261124-02) ---

/** 接続先が、この PC (localhost・127.0.0.1・[::1]) か */
export function isLoopbackBase(base) {
	try {
		const host = new URL(base).hostname.toLowerCase();
		return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
	} catch {
		return false;
	}
}

/** ファイルの値の前後の空白・BOM・CRLF を取る */
export function cleanToken(text) {
	return String(text).replace(/^﻿/, '').trim();
}

/**
 * 管理者トークンを探して { value, from } を返す。見つからなければ null。
 *
 * 探す順は --admin-token → 環境変数 AICHAT_ADMIN_TOKEN → プロジェクトの根の _secrets/admin.token。
 * ファイルは、接続先が同じ PC のときだけ読む。--url が別のホストなら、local の値は送らない
 * (よそのサーバーへ出さないため)。現在のフォルダは使わない (他プロジェクトから呼ばれるため)。
 */
export function findAdminToken() {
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
export function adminHeaders() {
	const found = findAdminToken();
	if (found) return { 'X-AiChat-Admin-Token': found.value };

	console.error('管理者トークンが見つかりません。送らずに終わります。');
	console.error('  探した場所: --admin-token、環境変数 AICHAT_ADMIN_TOKEN、プロジェクトの _secrets/admin.token');
	if (!isLoopbackBase(requireBase())) {
		console.error('  接続先が別の PC なので、_secrets/admin.token は読みません。--admin-token か環境変数で渡してください。');
	}
	process.exit(1);
}

export function width(s) {
	let w = 0;
	for (const ch of s) w += /[ -~]/.test(ch) ? 1 : 2;
	return w;
}

/** 表示幅で右に詰める。全角を 2 桁として数える */
export function padEndW(text, w) {
	return text + ' '.repeat(Math.max(0, w - width(text)));
}

/** 表示幅で左に詰める */
export function padStartW(text, w) {
	return ' '.repeat(Math.max(0, w - width(text))) + text;
}

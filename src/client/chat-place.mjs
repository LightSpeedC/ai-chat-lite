/*
 * 接続先を決める (i261230-02)。
 *
 * 引数 (--port・--url) があれば引数だけを見る。無いときだけ、環境変数 AICHAT_URL を
 * 使う (決定 100-A)。どちらも無ければ決めない。既定値は持たない。既定を本番にすると、
 * 試験のつもりで叩いたものが本番に入る。実際にそれが起きた。
 *
 * 環境変数を足したことで同じ事故が戻らないよう、次のときは AICHAT_URL を使わない。
 *   - --access-token がある (101-A)。あるサーバー用のトークンを、別のサーバーへ送らない
 *   - restart・shutdown・admin (102-A)。全プロジェクトに影響するので、どのサーバーかを毎回書く
 *   - --port・--url を書いたのに、値が取れない。書いたつもりが本番へ流れる
 *   - ほかのオプションの値が、接続先やトークンのオプションになっている (-r $room -p 1234 の
 *     $room が空で、引数ごと消えた形)。書いたつもりの -p や -a を見落とす
 *
 * 環境変数の値はホスト名を含む。引数に書いていない値が会話の記録に残らないよう、
 * 画面にはポートだけを出す。
 *
 * Rust 版 (src/cli-rs/src/place.rs) と同じ判断・同じ文にする。値の読み方は、同じ表
 * (tests/helpers/aichat-url-cases.json) を両方の試験で流して守る。
 */

/** 環境変数の名前 */
export const URL_ENV = 'AICHAT_URL';

/** AICHAT_URL を使わず、接続先の引数を必須にするコマンド (102-A) */
export const NEEDS_ARG = ['restart', 'shutdown', 'admin'];

/** 接続先のオプション。長い形と短い形 */
const PLACE_OPTIONS = [['port', 'p'], ['url', 'u']];

/** 値を好きに書けるオプション。`--find -p` は、-p という語を探しているだけである */
const FREE_TEXT = ['--find', '--description'];

/** 接続先かアクセストークンのオプションに見える語 */
const PLACE_WORD = /^(--(port|url|access-token)|-[pua])(=|$)/;

/**
 * AICHAT_URL の値を読む。使える形は http://ホスト と http://ホスト:ポート だけ。
 *
 * https と IPv6 は Rust 版が繋げないので断る。片方の CLI だけが動く値を許さない。
 *
 * @param {string | null | undefined} raw
 * @returns {{kind: 'none'} | {kind: 'bad'} | {kind: 'ok', host: string, port: number, url: string}}
 */
export function readEnvUrl(raw) {
	const value = (raw ?? '').trim();
	if (value === '') return { kind: 'none' };

	const m = /^http:\/\/([A-Za-z0-9._-]+)(?::(\d{1,5}))?\/*$/.exec(value);
	if (!m) return { kind: 'bad' };
	const port = m[2] === undefined ? 80 : Number(m[2]);
	if (port < 1 || port > 65535) return { kind: 'bad' };
	return { kind: 'ok', host: m[1], port, url: `http://${m[1]}:${port}` };
}

/**
 * --url の値からポートを読む。省いてあれば、その仕組みの既定 (http は 80)。
 *
 * 数える側の基準と、待受けのコマンド行の両方をここで読む。別々に読むと、同じ URL
 * なのに番号が割れて、自分の待受けが無いように見える。
 *
 * @param {string} url
 */
export function portOfUrl(url) {
	const m = /^(?:([a-z]+):\/\/)?([^/?#]*)/i.exec(url);
	const port = /:(\d+)$/.exec(m?.[2] ?? '');
	if (port) return Number(port[1]);
	return (m?.[1] ?? '').toLowerCase() === 'https' ? 443 : 80;
}

/** 環境変数から取った接続先の、画面に出す形。ホスト名は出さない */
export const envLabel = (port) => `:${port} (${URL_ENV})`;

/**
 * サーバーが返した文から、AICHAT_URL のホスト名を伏せる。
 *
 * サーバーは、許していない Host を断るとき、その値を文に入れて返す。
 *
 * @param {string} text
 * @param {string} host
 */
export function hideHost(text, host) {
	const name = host.replaceAll('.', '\\.');
	return text.replace(new RegExp(`(?<![A-Za-z0-9_-])${name}(?![A-Za-z0-9_-])`, 'gi'), `(${URL_ENV} のホスト)`);
}

/**
 * @typedef {object} Place
 * @property {string | null} base 繋ぐ先。決まらなければ null
 * @property {string | null} display 画面に出す形
 * @property {number | null} port
 * @property {string} where 見本のコマンドに足す接続先。先頭に空白を含む (' -p 8787')。環境変数のときは空
 * @property {boolean} fromEnv
 * @property {string[] | null} why 決まらない理由。何も指定が無いだけなら null
 */

/**
 * 接続先を決める。引数の書き方の誤りは error に入れて返し、呼ぶ側がすぐ止める。
 *
 * why は --help では使わない。使い方は、接続先が決まらなくても出せるようにする。
 *
 * @param {object} given
 * @param {string | null} given.port
 * @param {string | null} given.url
 * @param {string | null} given.token --access-token の値
 * @param {[string, string | undefined][]} given.optionPairs オプションの位置にある語と、その値
 * @param {string | undefined} given.command
 * @param {string | undefined} given.env AICHAT_URL の値
 * @returns {{error: string} | {place: Place}}
 */
export function decidePlace({ port, url, token, optionPairs, command, env }) {
	const optionWords = optionPairs.map(([word]) => word);
	for (const [long, short] of [...PLACE_OPTIONS, ['access-token', 'a']]) {
		for (const flag of [`--${long}`, `-${short}`]) {
			if (optionWords.some((w) => w.startsWith(`${flag}=`))) {
				return { error: `${flag}= の形は使えません。${flag} の後ろを空白で区切って、値を書いてください。` };
			}
			if (long === 'access-token') continue;
			const value = long === 'port' ? port : url;
			if (optionWords.includes(flag) && (value ?? '') === '') return { error: `${flag} に値がありません。` };
		}
	}

	if (url !== null && port !== null) return { error: '--url と --port は同時に指定できません。どちらか一方にしてください。' };
	if (url !== null) {
		const base = url.replace(/\/+$/, '');
		return { place: { base, display: base, port: portOfUrl(base), where: ` -u ${url}`, fromEnv: false, why: null } };
	}
	if (port !== null) {
		if (!/^\d+$/.test(port)) return { error: `--port には数だけを渡してください: ${port}` };
		const base = `http://localhost:${port}`;
		return { place: { base, display: base, port: Number(port), where: ` -p ${port}`, fromEnv: false, why: null } };
	}

	/** @type {(why: string[] | null, display?: string | null) => {place: Place}} */
	const undecided = (why, display = null) => ({ place: { base: null, display, port: null, where: '', fromEnv: false, why } });

	const swallowed = optionPairs.find(([word, value]) => !FREE_TEXT.includes(word) && PLACE_WORD.test(value ?? ''));
	if (swallowed) return { error: `${swallowed[0]} に値がありません。` };

	// 変数が無くても、先に見る。後にすると、使えない AICHAT_URL の設定を勧めてしまう
	if (token !== null || optionWords.includes('--access-token') || optionWords.includes('-a')) {
		return undecided([
			'接続先が指定されていません。--access-token を渡すときは、--port <ポート> か --url <URL> も渡してください。',
			`  環境変数 ${URL_ENV} は使いません。あるサーバー用のトークンを、別のサーバーへ送らないためです。`,
		]);
	}
	if (NEEDS_ARG.includes(command ?? '')) {
		return undecided([
			`接続先が指定されていません。${command} には、--port <ポート> か --url <URL> を渡してください。`,
			`  環境変数 ${URL_ENV} は使いません。全プロジェクトに影響する操作なので、どのサーバーかを毎回書きます。`,
		]);
	}

	const found = readEnvUrl(env);
	if (found.kind === 'none') return undecided(null);
	if (found.kind === 'bad') {
		return undecided(
			[
				`環境変数 ${URL_ENV} の値は、接続先として使えません。繋がずに終わります。`,
				'  使える形: http://ホスト か http://ホスト:ポート (https:// はまだ使えません)',
			],
			`(${URL_ENV} の値が使えません)`
		);
	}
	return { place: { base: found.url, display: envLabel(found.port), port: found.port, where: '', fromEnv: true, why: null } };
}

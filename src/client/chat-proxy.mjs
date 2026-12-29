import { isIPv4 } from 'node:net';

/*
 * HTTP プロキシを通すかどうかを決める (i261227-0a)。
 *
 * 判断は Rust 版 (src/cli-rs/src/proxy.rs)と同じにする。片方だけ違うと、同じ PC で
 * 片方の CLI だけが繋がらない。同じ表 (tests/helpers/proxy-cases.json)を両方の
 * 試験で使って確かめる。
 *
 * node の proxyEnv には頼らない。この PC 宛て (127.0.0.1)も中継に回すうえ、
 * node の版と bun で動きが変わりうる。
 *
 * プロキシの URL・ホスト名・認証の値は、どこにも出さない。new URL も使わない。
 * 読めない値を渡すと、例外が元の値を持って飛ぶため。
 */

/**
 * @typedef {{host: string, port: number, auth: string|null}} Proxy
 *   host は IPv6 の囲みを外したもの。auth は Proxy-Authorization に入れる値
 *
 * @typedef {{kind: 'direct'|'no_proxy'|'proxy'|'refused', proxy: Proxy|null, refused: string|null}} Route
 *   direct   … この PC 宛てか、変数が無い
 *   no_proxy … 変数はあるが、no_proxy に当たるので直接
 *   proxy    … 通す
 *   refused  … 値を使えないので、繋がずに止まる。refused は変数の名前 (値は持たせない)
 */

/**
 * この相手への道を決める。port は、URL で省かれていれば 80 を渡す。
 *
 * 順は、この PC 宛てか → no_proxy に当たるか → プロキシの値を読む。値を読むのを
 * 最後にするのは、読めない値があっても、通さない相手には繋がるようにするため。
 *
 * @param {string} rawHost
 * @param {number} port
 * @param {Record<string, string|undefined>} env 環境変数。試験で差し替えられるよう、引数で受ける
 * @returns {Route}
 */
export function decideRoute(rawHost, port, env) {
	const host = plainHost(rawHost);
	if (isThisPc(host)) return { kind: 'direct', proxy: null, refused: null };

	const found = firstOf(['http_proxy', 'HTTP_PROXY'], env);
	if (!found) return { kind: 'direct', proxy: null, refused: null };

	const except = firstOf(['no_proxy', 'NO_PROXY'], env);
	if (except && except.value.split(/[,\x00-\x20]+/).some((entry) => entryHits(entry, host, port))) {
		return { kind: 'no_proxy', proxy: null, refused: null };
	}

	const proxy = parseProxyUrl(found.value);
	return proxy ? { kind: 'proxy', proxy, refused: null } : { kind: 'refused', proxy: null, refused: found.name };
}

/** 先にある変数を取る。空の値は無いものとする */
function firstOf(names, env) {
	for (const name of names) {
		const value = trimAscii(env[name] ?? '');
		if (value !== '') return { name, value };
	}
	return null;
}

/** 前後の空白と制御文字を落とす。Rust 版と同じ範囲にするため、trim は使わない */
function trimAscii(text) {
	return text.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, '');
}

/** 比べるための形。小文字にし、IPv6 の囲みと末尾の点を落とす */
function plainHost(host) {
	return host.replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '').toLowerCase();
}

/** この PC 宛てか (localhost・127.0.0.0/8・::1)。127.1 の短い形も数える */
function isThisPc(host) {
	return host === 'localhost' || host === '::1' || /^127(\.\d+){1,3}$/.test(host);
}

/** no_proxy の項目 1 つが、相手に当たるか。読めない項目は当たらない */
function entryHits(entry, host, port) {
	const place = splitPort(entry);
	if (!place) return false;
	if (place.port !== null && place.port !== port) return false;
	if (place.name === '*') return true;

	// IPv4 の範囲。相手が IP で書かれているときだけ比べる (名前は引かない)
	const slash = place.name.indexOf('/');
	if (slash >= 0) {
		const start = place.name.slice(0, slash);
		const bits = parseNumber(place.name.slice(slash + 1), 32);
		if (bits === null || !isIPv4(host) || !isIPv4(start)) return false;
		// ビット演算は 32 ビットの符号付きになるので、割り算で上の桁だけを比べる
		const size = 2 ** (32 - bits);
		return Math.floor(v4Number(host) / size) === Math.floor(v4Number(start) / size);
	}

	const name = plainHost(place.name.replace(/^\*?\./, ''));
	if (name === '') return false;
	// 相手が IP なら、後ろの一部の一致は使わない (0.2 を 192.0.0.2 に当てない)
	return host === name || (!isIPv4(host) && host.endsWith(`.${name}`));
}

const v4Number = (text) => text.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);

/**
 * 末尾の「:ポート」を分ける。囲みの無い IPv6 はポートを持てない。
 * ポートか囲みの形が違えば null
 */
function splitPort(text) {
	const boxed = /^\[([^\]]*)\](?::(.*))?$/s.exec(text);
	const plain = boxed ? null : /^([^:]*):([^:]*)$/s.exec(text);
	if (text.startsWith('[') && !boxed) return null;

	const [, name, portText] = boxed ?? plain ?? [null, text, undefined];
	if (portText === undefined) return { name, port: null };
	const port = parseNumber(portText, 65535);
	return port ? { name, port } : null;
}

/** 数字だけの並びを、上限までの数として読む */
function parseNumber(text, max) {
	return /^[0-9]+$/.test(text) && Number(text) <= max ? Number(text) : null;
}

/**
 * プロキシの値を読む。使えなければ null。
 *
 * 受けるのは http://ユーザ:パスワード@ホスト:ポート。http://・認証・ポートは省ける。
 *
 * @param {string} raw
 * @returns {Proxy|null}
 */
export function parseProxyUrl(raw) {
	const value = trimAscii(raw);
	const mark = value.indexOf('://');
	if (mark >= 0 && value.slice(0, mark).toLowerCase() !== 'http') return null;
	const rest = mark >= 0 ? value.slice(mark + 3) : value;

	// 後ろに付いてよいのは / だけ。パスワードに生の / があるときも、ここで止まる
	const end = rest.search(/[/?#]|$/);
	if (rest.slice(end) !== '' && rest.slice(end) !== '/') return null;

	const authority = rest.slice(0, end);
	const at = authority.lastIndexOf('@');
	const placeText = authority.slice(at + 1);
	const place = splitPort(placeText);
	// 引用符は、値を囲んだまま入れた書き誤り。ホストの名前には使えない
	if (!place || place.name === '' || /[\x00-\x20\x7f[\]"']/.test(place.name)) return null;
	if (place.name.includes(':') && !placeText.startsWith('[')) return null;

	const auth = basicAuth(at < 0 ? '' : authority.slice(0, at));
	return auth === undefined ? null : { host: place.name, port: place.port ?? 80, auth };
}

/** URL の「ユーザ:パスワード」を Basic … にする。無ければ null、壊れていれば undefined */
function basicAuth(userinfo) {
	if (userinfo === '') return null;
	const colon = userinfo.indexOf(':');
	const user = decodePercent(colon < 0 ? userinfo : userinfo.slice(0, colon));
	const pass = decodePercent(colon < 0 ? '' : userinfo.slice(colon + 1));
	if (!user || !pass) return undefined;
	return `Basic ${Buffer.concat([user, Buffer.from(':'), pass]).toString('base64')}`;
}

/**
 * %41 の符号をバイトに戻す。% の後ろが 16 進 2 桁でなければ null。
 *
 * decodeURIComponent は使わない。文字にならないバイト (%FF)を受けず、
 * 読めないときに例外を投げる。
 */
function decodePercent(text) {
	if (/%(?![0-9a-fA-F]{2})/.test(text)) return null;
	const parts = text.split(/(%[0-9a-fA-F]{2})/);
	return Buffer.concat(parts.map((p, i) => (i % 2 === 1 ? Buffer.from(p.slice(1), 'hex') : Buffer.from(p, 'utf8'))));
}

/**
 * サーバーが 503 を返すときの error。src/server/maintenance-handler.mjs と同じ文にする。
 * ずれると、プロキシを通したときにメンテナンス中と読めなくなる (tests/client-proxy.test.mjs が見る)
 */
const MAINTENANCE_ERROR = 'メンテナンス中です';

/**
 * プロキシを通した応答が、サーバーの答えの形をしているか。
 *
 * サーバーの成功は JSON のオブジェクト、失敗は error を文字列で持つオブジェクト。
 * 503 はメンテナンス中だけなので、文まで同じかを見る。同じ番号をプロキシも返す。
 * 407・502・504 はこのサーバーが返さないので、中身を見ずにプロキシの答えとする。
 *
 * @param {number} status
 * @param {any} body JSON として読めた値。読めなければ undefined
 */
export function isServerReply(status, body) {
	if (status === 407 || status === 502 || status === 504) return false;
	if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
	if (status === 503) return body.error === MAINTENANCE_ERROR;
	return (status >= 200 && status < 300) || typeof body.error === 'string';
}

/** 2 回送ると、2 件になる要求か。/api/ack は同じ位置を確定するだけなので、何度でもよい */
export function isOnceOnly(method, path) {
	return method === 'POST' && path !== '/api/ack';
}

/**
 * 届いたか分からないときに、どのコマンドで確かめるか。
 * 名前の変更と書庫の出し入れは、発言の並びだけでは分からない
 */
export function whereToCheck(path) {
	const wide = ['/api/admin/rename', '/api/admin/archive', '/api/admin/restore'];
	return wide.includes(path) ? 'recent・who・archives' : 'recent';
}

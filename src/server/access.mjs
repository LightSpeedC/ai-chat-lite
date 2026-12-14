import { isIP } from 'node:net';
import { hostname } from 'node:os';

import { ALLOWED_HOSTS } from './config.mjs';

/*
 * 別の PC に開くための守り (i261215-01)。
 *
 * 読み書きは認証なしで通す。守るのは次の 2 つだけである。
 *   - サーバーを止める操作は、自分の PC からだけ受ける
 *   - ブラウザで開いた別のページが、利用者の代わりに叩くのを断る
 */

/**
 * 自分の PC からの要求か。
 *
 * 中継 (リバースプロキシ) の後ろでは、接続元がすべて loopback になる。
 * 中継が付けるヘッダがあるものは、自分の PC と見なさない。
 */
export function isLocalRequest(req) {
	if (['x-forwarded-for', 'x-real-ip', 'forwarded'].some((name) => req.headers[name] !== undefined)) return false;
	const address = req.socket.remoteAddress ?? '';
	return address === '::1' || /^(::ffff:)?127\./.test(address);
}

/** 「名前:ポート」から名前だけを取り出す */
function hostNameOf(host) {
	const bracket = /^\[([^\]]*)\]/.exec(host);
	return (bracket ? bracket[1] : host.replace(/:\d*$/, '')).toLowerCase();
}

/**
 * この Host で呼ばれてよいか。
 *
 * 知らないドメインを自分の PC に向ける手口 (DNS rebinding)を断る。IP と、
 * ドットの無い名前・*.local・自分のホスト名は、外のドメインでは名乗れない。
 * ドメイン名で公開するときは AICHAT_ALLOWED_HOSTS に足す。
 */
export function isAllowedHost(host, extra = ALLOWED_HOSTS, self = hostname()) {
	// ブラウザは必ず付ける。無いのはブラウザ以外なので通す
	if (host === undefined) return true;
	const name = hostNameOf(host);
	return (
		isIP(name) !== 0 ||
		!name.includes('.') ||
		name.endsWith('.local') ||
		name === self.toLowerCase() ||
		extra.includes(name)
	);
}

/** Origin が、呼ばれた先と同じか、足した名前か */
function isAllowedOrigin(origin, host) {
	let url;
	try {
		url = new URL(origin);
	} catch {
		return false;
	}
	return url.host === String(host).toLowerCase() || ALLOWED_HOSTS.includes(url.hostname);
}

/**
 * 断る理由があれば { status, error } を返す。無ければ null。
 *
 * POST を JSON に限るのは、別のページからは JSON を黙って送れないためである
 * (ブラウザが先に可否を尋ね、こちらは答えない)。
 */
export function checkBrowserRequest(req) {
	const { host, origin } = req.headers;
	if (!isAllowedHost(host)) {
		return { status: 403, error: `この Host では受け付けません: ${host} (AICHAT_ALLOWED_HOSTS に足せます)` };
	}
	if (req.method !== 'POST') return null;
	if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) {
		return { status: 415, error: 'POST は Content-Type: application/json で送ってください' };
	}
	if (origin !== undefined && !isAllowedOrigin(origin, host)) {
		return { status: 403, error: `別のページからの操作は受け付けません: ${origin}` };
	}
	return null;
}

/** 要求の URL を読む。読めなければ null */
export function parseUrl(req) {
	try {
		return new URL(req.url, 'http://localhost');
	} catch {
		return null;
	}
}

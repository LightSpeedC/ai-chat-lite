import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';

import { nowJst } from './time.mjs';
import { log as defaultLog } from './log.mjs';
import { isLocalRequest } from './access.mjs';

/*
 * 管理者トークン (i261124-02)。
 *
 * shutdown と restart は、名前をつけて発行した管理者トークンを持つ者だけが呼べる。
 * 値そのものは保存せず、SHA-256 のハッシュだけを JSON ファイルに残す。
 * ファイルが読まれても、値は分からない。
 *
 * 表はメモリに持ち、書き込みは同期で 1 本ずつ行う。Node は 1 本のスレッドで動くので、
 * 発行 (new) と「最後に使った日時」の更新が、互いの更新を取りこぼさない。
 */

/** ファイルが壊れている・読めないとき。作り直さずに止めるための目印 */
export class AdminTokenFileError extends Error {}

/** 予約した名前。最初の管理者で、同じ PC だけから使え、取り消せない */
export const LOCAL_NAME = 'local';

const NAME_PATTERN = /^[A-Za-z0-9._-]{1,32}$/;

/** 値のハッシュ (16 進数) */
export function hashToken(value) {
	return createHash('sha256').update(String(value)).digest('hex');
}

/** 前後の空白・BOM・CRLF を取る (PowerShell で書くと付く) */
function clean(text) {
	return String(text).replace(/^﻿/, '').trim();
}

/** 同じフォルダの一時ファイルへ書いてから置き換える。置き換えの EPERM は短く再試行する */
function writeAtomic(file, text) {
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, text);
	for (let attempt = 0; ; attempt++) {
		try {
			renameSync(tmp, file);
			return;
		} catch (err) {
			if (attempt >= 5 || (err.code !== 'EPERM' && err.code !== 'EBUSY')) {
				try {
					unlinkSync(tmp);
				} catch {
					// 消せなくても、元の失敗を知らせる方が大事
				}
				throw err;
			}
			Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
		}
	}
}

function parseTable(file) {
	const raw = readFileSync(file, 'utf8');
	let data;
	try {
		data = JSON.parse(clean(raw));
	} catch {
		throw new AdminTokenFileError(`管理者トークンの表を読めません (JSON が壊れています): ${file}`);
	}
	if (!data || typeof data !== 'object' || !Array.isArray(data.tokens)) {
		throw new AdminTokenFileError(`管理者トークンの表の形が違います: ${file}`);
	}
	for (const t of data.tokens) {
		if (!t || typeof t.name !== 'string' || !/^[0-9a-f]{64}$/.test(t.hash ?? '')) {
			throw new AdminTokenFileError(`管理者トークンの表に壊れた行があります: ${file}`);
		}
	}
	return data.tokens.map((t) => ({
		name: t.name,
		hash: t.hash,
		remote: t.remote === true,
		created: String(t.created ?? ''),
		last_used: String(t.last_used ?? ''),
		revoked: String(t.revoked ?? ''),
	}));
}

/**
 * 管理者トークンの表を開く。ファイルが無ければ空で始める。
 * 壊れていたら AdminTokenFileError を投げ、ファイルには触らない。
 */
export function createAdminTokens(file) {
	const entries = existsSync(file) ? parseTable(file) : [];

	function save() {
		writeAtomic(file, `${JSON.stringify({ version: 1, tokens: entries }, null, '\t')}\n`);
	}

	const find = (name) => entries.find((t) => t.name === name);

	return {
		/** 値が有効なら { name, remote }。取り消し済み・知らない値は null */
		verify(value) {
			if (typeof value !== 'string' || value === '') return null;
			const given = Buffer.from(hashToken(value), 'hex');
			let hit = null;
			// 見つかっても最後まで回す (どこで見つかったかを時間に出さない)
			for (const t of entries) {
				if (t.revoked !== '') continue;
				if (timingSafeEqual(given, Buffer.from(t.hash, 'hex'))) hit = { name: t.name, remote: t.remote };
			}
			return hit;
		},

		/** 新しい値を作って返す。値はここでしか見られない */
		issue(name, { remote = false } = {}) {
			if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
				throw new Error('名前は英数字と . _ - の 1〜32 文字にしてください');
			}
			if (name === LOCAL_NAME) throw new Error(`${LOCAL_NAME} は予約した名前です`);
			if (find(name)) throw new Error(`${name} はすでにあります (取り消した名前も作り直せません)`);
			const value = randomUUID();
			entries.push({ name, hash: hashToken(value), remote: remote === true, created: nowJst(), last_used: '', revoked: '' });
			try {
				save();
			} catch (err) {
				// 保存できないまま、名前だけが使われた状態にしない
				entries.pop();
				throw err;
			}
			return value;
		},

		/** 取り消す。名前が無ければ false */
		revoke(name) {
			if (name === LOCAL_NAME) throw new Error(`${LOCAL_NAME} は取り消せません`);
			const t = find(name);
			if (!t) return false;
			if (t.revoked === '') {
				t.revoked = nowJst();
				try {
					save();
				} catch (err) {
					// 保存できなかったのに、取り消した扱いにしない
					t.revoked = '';
					throw err;
				}
			}
			return true;
		},

		/** 最初の管理者の値を合わせる。同じ PC だけから使え、取り消せない */
		ensureLocal(value) {
			const hash = hashToken(value);
			const t = find(LOCAL_NAME);
			const before = t ? { ...t } : null;
			if (t) {
				if (t.hash === hash && t.revoked === '' && !t.remote) return;
				t.hash = hash;
				t.remote = false;
				t.revoked = '';
			} else {
				entries.push({ name: LOCAL_NAME, hash, remote: false, created: nowJst(), last_used: '', revoked: '' });
			}
			try {
				save();
			} catch (err) {
				if (before) Object.assign(t, before);
				else entries.pop();
				throw err;
			}
		},

		hasLocal() {
			return find(LOCAL_NAME) !== undefined;
		},

		touch(name) {
			const t = find(name);
			if (!t) return;
			t.last_used = nowJst();
			// 「最後に使った日時」が保存できなくても、止める操作は通す (止めたいときに止められなくなるため)
			try {
				save();
			} catch (err) {
				defaultLog.warn(`管理者トークンの使用日時を保存できませんでした: ${err?.message ?? err}`);
			}
		},

		/** 値もハッシュも含めない */
		list() {
			return entries.map(({ name, remote, created, last_used, revoked }) => ({ name, remote, created, last_used, revoked }));
		},
	};
}

/**
 * 最初の管理者 (local) の値を決めて、表に合わせる。起動時に 1 度だけ呼ぶ。
 *
 * 環境変数 → admin.token → 生成、の順。生成したときだけ admin.token に書く。
 * 書くときは排他的に作るので、二重起動ではじかれた側が上書きしない。
 */
export function bootstrapLocal(tokens, { env, tokenFile, log = defaultLog, generate = randomUUID } = {}) {
	const fromEnv = typeof env === 'string' ? clean(env) : '';
	if (fromEnv !== '') {
		tokens.ensureLocal(fromEnv);
		return { source: 'env', generated: false };
	}

	// 空のファイルは「無い」と同じに扱い、作り直す (書き込み途中のクラッシュや、手で空にした場合)
	let emptyFile = false;
	if (existsSync(tokenFile)) {
		const fromFile = clean(readFileSync(tokenFile, 'utf8'));
		if (fromFile !== '') {
			tokens.ensureLocal(fromFile);
			return { source: 'file', generated: false };
		}
		emptyFile = true;
	}

	const lost = tokens.hasLocal();
	const value = generate();
	mkdirSync(dirname(tokenFile), { recursive: true });
	try {
		// 空のファイルは上書きする。無いときは排他的に作り、同時に起動した相手が先に書いたら、そちらを使う
		writeFileSync(tokenFile, `${value}\n`, { flag: emptyFile ? 'w' : 'wx' });
	} catch (err) {
		if (err.code !== 'EEXIST') throw err;
		// 同時に起動した相手が先に書いた。そちらの値を使う
		const other = clean(readFileSync(tokenFile, 'utf8'));
		if (other === '') throw err;
		tokens.ensureLocal(other);
		return { source: 'file', generated: false };
	}
	tokens.ensureLocal(value);
	if (lost) log.warn('表に local がありましたが、鍵 (環境変数 AICHAT_ADMIN_TOKEN か admin.token) がありません。作り直しました');
	return { source: 'generated', generated: true };
}

/**
 * 失敗が続いた接続元を、一時的に断る。
 * 数えるのは窓 (windowMs) の中の失敗だけ。max 回に達したら banMs の間、断る。
 * 表は maxKeys 件を超えない (増え続けると、それ自体が穴になる)。
 */
export function createFailLimiter({ max = 5, windowMs = 60_000, banMs = 300_000, maxKeys = 1000, now = Date.now } = {}) {
	const table = new Map();

	/** 遮断中でない行を古い順に捨てる。遮断中の行は捨てない (捨てると、遮断を外せてしまう) */
	function trim(limit) {
		if (table.size <= limit) return;
		const t = now();
		for (const [key, v] of table) {
			if (table.size <= limit) return;
			if (v.blockedUntil <= t) table.delete(key);
		}
	}

	return {
		isBlocked(key) {
			const v = table.get(key);
			return v !== undefined && v.blockedUntil > now();
		},

		recordFail(key) {
			const t = now();
			const known = table.get(key);
			if (!known) {
				// 新しい接続元を入れる余地を作る。遮断中の行しか無くて空かなければ、数えずに捨てる
				trim(maxKeys - 1);
				if (table.size >= maxKeys) return;
			}
			const v = known ?? { fails: [], blockedUntil: 0 };
			v.fails = v.fails.filter((at) => t - at < windowMs);
			v.fails.push(t);
			if (v.fails.length >= max) {
				v.blockedUntil = t + banMs;
				v.fails = [];
			}
			table.delete(key);
			table.set(key, v);
		},

		size() {
			return table.size;
		},
	};
}

/**
 * 接続元の数える単位。IPv6 は /64、IPv4 射影は IPv4。
 * X-Forwarded-For は使わない (偽れるため)。
 */
export function limiterKey(address) {
	if (typeof address !== 'string' || address === '') return 'unknown';
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
	if (mapped) return mapped[1];
	if (!address.includes(':')) return address;

	const [headText, tailText] = address.replace(/%.*$/, '').split('::');
	const head = headText ? headText.split(':') : [];
	const tail = tailText === undefined ? [] : tailText ? tailText.split(':') : [];
	const zeros = tailText === undefined ? 0 : Math.max(0, 8 - head.length - tail.length);
	const groups = [...head, ...Array(zeros).fill('0'), ...tail];
	return `${groups.slice(0, 4).map((g) => g.toLowerCase().padStart(4, '0')).join(':')}/64`;
}

/* ---- サーバーが使う口 ---- */

const HEADER = 'x-aichat-admin-token';

let current = { tokens: null, limiter: createFailLimiter() };

/** サーバーが使う表を差し込む。起動時に main.mjs が、試験は値を注入するために呼ぶ */
export function setAdminTokens(tokens, limiter = createFailLimiter()) {
	current = { tokens, limiter };
}

export function getAdminTokens() {
	return current.tokens;
}

/**
 * 管理者の口 (/api/admin/exit・/api/admin/tokens) を通してよいか。
 *
 * 同じ PC は、有効なトークンがあれば通す。別の PC は、別の PC から使える印 (remote) の
 * 付いた有効なトークンのときだけ通す。別の PC からの失敗が続いたら、正しい値も断る。
 * 自分の PC は遮断の対象にしない (復旧の口を塞がないため)。
 * ログに値は書かない。
 */
export function authorizeAdmin(req, { log = defaultLog } = {}) {
	const { tokens, limiter } = current;
	const from = req.socket.remoteAddress ?? '不明';
	if (!tokens) return { ok: false, status: 403, error: '管理者トークンの表を読み込んでいません' };

	const local = isLocalRequest(req);
	const key = limiterKey(req.socket.remoteAddress);
	if (!local && limiter.isBlocked(key)) {
		log.warn(`別の PC からの管理者の要求を、失敗が続いたため断りました (接続元: ${from})`);
		return { ok: false, status: 429, error: '失敗が続いたため、しばらく受け付けません。時間をおいてください' };
	}

	const given = req.headers[HEADER];
	const entry = typeof given === 'string' ? tokens.verify(given) : null;
	if (!entry) {
		if (!local) limiter.recordFail(key);
		log.warn(`管理者トークンが無い・違うため断りました (${typeof given === 'string' ? '値が違う' : '付いていない'} / 接続元: ${from})`);
		return { ok: false, status: 403, error: '管理者トークンが必要です (環境変数 AICHAT_ADMIN_TOKEN か、プロジェクトの _secrets/admin.token)' };
	}
	if (!local && !entry.remote) {
		log.warn(`別の PC から使えない管理者トークンです (名前: ${entry.name} / 接続元: ${from})`);
		return { ok: false, status: 403, error: 'この管理者トークンは、別の PC からは使えません' };
	}

	tokens.touch(entry.name);
	return { ok: true, name: entry.name, remote: entry.remote, local };
}

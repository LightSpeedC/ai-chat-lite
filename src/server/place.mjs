import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';

/**
 * 2 つのフォルダが同じ場所かを、書き方でなく実体で比べる (i261227-03)。
 *
 * 文字列の一致で比べると、/ 区切り・小文字のドライブ・相対パス・リンク・subst の
 * ドライブで渡された本番の置き場を、別の場所と取り違える。
 *
 * 事実だけを返し、どう扱うか (本番とみなすか・見張るか) は使う側が決める。
 *
 * 【例外を投げない】
 * config.mjs が読み込みの途中で呼ぶ。ここで落ちると、サービス・控えのタスク・
 * node 版の CLI が全部止まる。読むのも node の標準の部品だけにする。
 *
 * @param {string} a
 * @param {string} b
 * @returns {'same' | 'nested' | 'other' | 'unreadable'}
 *   same       実体が同じフォルダ
 *   nested     片方がもう片方を含む (向きは問わない)
 *   other      関係の無いフォルダ
 *   unreadable 「無い」以外の理由で確かめられない
 */
export function comparePlaces(a, b) {
	try {
		if (!isUsable(a) || !isUsable(b)) return 'unreadable';
		// 書き方が同じなら、実体を調べるまでもない。調べられないフォルダでも答えられる
		if (keyOf(resolve(a)) === keyOf(resolve(b)) && !a.includes('\0')) return 'same';
		const realA = realPlace(a);
		const realB = realPlace(b);
		const keyA = keyOf(realA);
		const keyB = keyOf(realB);
		if (keyA === keyB) return 'same';

		// 管理共有のように、パスは違っても同じフォルダを指すことがある。番号でも比べる
		const idA = idOf(realA);
		const idB = idOf(realB);
		if (idA && idA === idB) return 'same';

		if (isInside(keyA, keyB) || isInside(keyB, keyA)) return 'nested';
		if (hasAncestor(realA, idB) || hasAncestor(realB, idA)) return 'nested';
		return 'other';
	} catch {
		return 'unreadable';
	}
}

function isUsable(path) {
	return typeof path === 'string' && path.trim() !== '';
}

/**
 * 実体のパスに直す。まだ無いフォルダは、親をたどってある所まで直し、残りを足す。
 *
 * 「無い」以外の失敗 (権限が無い等) は、そのまま投げる。
 */
function realPlace(path) {
	let current = resolve(path);
	const rest = [];
	for (;;) {
		try {
			return join(realpathSync.native(current), ...rest);
		} catch (err) {
			if (err?.code !== 'ENOENT') throw err;
			// 名前はあるのに実体が無いのは、先の無いリンク。どこを指すか確かめられない
			if (lstatSync(current, { throwIfNoEntry: false })) throw err;
		}
		const parent = dirname(current);
		// 無いドライブでは X:\ の親も X:\ になる。ここで止めないと終わらない
		if (parent === current) return join(current, ...rest);
		rest.unshift(basename(current));
		current = parent;
	}
}

/** 文字列で比べるための形。末尾の区切りを落とし、Windows では小文字にそろえる */
function keyOf(path) {
	let key = path;
	while (key.length > 1 && key.endsWith(sep)) key = key.slice(0, -1);
	return process.platform === 'win32' ? key.toLowerCase() : key;
}

function isInside(inner, outer) {
	return inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * フォルダの番号。無いか、番号を持たないファイルシステムなら空。
 *
 * 「無い」以外の失敗は投げる。空にすると、本番の置き場を「別」と答えうる。
 */
function idOf(path) {
	const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
	return !stat || stat.ino === 0n ? '' : `${stat.dev}:${stat.ino}`;
}

/** 親のどれかが、その番号のフォルダか */
function hasAncestor(path, id) {
	if (!id) return false;
	for (let current = path, parent = dirname(current); parent !== current; current = parent, parent = dirname(current)) {
		if (idOf(parent) === id) return true;
	}
	return false;
}

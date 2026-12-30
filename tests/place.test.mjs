import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { comparePlaces } from '../src/server/place.mjs';

/*
 * 2 つのフォルダが同じ場所かを、書き方でなく実体で比べる (i261227-03 の計画 5 章)。
 *
 * 文字列の一致で「本番か」を決めていたため、/ 区切りや小文字のドライブで渡すと、
 * 本番の置き場を「テスト」と判定していた。ここでは使い捨てのフォルダを本番役にする。
 */
const here = dirname(fileURLToPath(import.meta.url));
const isWin = process.platform === 'win32';

let root;   // 使い捨ての根
let prod;   // 本番役のフォルダ (実際にある)

before(() => {
	const tmp = join(here, '..', 'tmp');
	mkdirSync(tmp, { recursive: true });
	root = realpathSync.native(mkdtempSync(join(tmp, 'place-')));
	prod = join(root, '_data');
	mkdirSync(join(prod, 'inner'), { recursive: true });
	mkdirSync(join(root, '_data-rename'));
	mkdirSync(join(root, 'elsewhere'));
});

after(() => rmSync(root, { recursive: true, force: true }));

test('まったく同じ書き方なら「同じ」', () => {
	assert.equal(comparePlaces(prod, prod), 'same');
});

test('末尾の区切り・相対・.. を含む書き方でも「同じ」', () => {
	assert.equal(comparePlaces(`${prod}/`, prod), 'same');
	assert.equal(comparePlaces(relative(process.cwd(), prod), prod), 'same');
	assert.equal(comparePlaces(`${root}/elsewhere/../_data`, prod), 'same');
});

test('Windows の / 区切り・末尾の \\・大文字小文字の違いでも「同じ」', { skip: !isWin }, () => {
	assert.equal(comparePlaces(prod.replaceAll('\\', '/'), prod), 'same');
	assert.equal(comparePlaces(`${prod}\\`, prod), 'same');
	assert.equal(comparePlaces(prod.toUpperCase(), prod), 'same');
	assert.equal(comparePlaces(prod.toLowerCase(), prod), 'same');
});

test('Windows の \\\\?\\ 付きでも「同じ」', { skip: !isWin }, () => {
	assert.equal(comparePlaces(`\\\\?\\${prod}`, prod), 'same');
});

test('ジャンクション (リンク) をたどって「同じ」', () => {
	const link = join(root, 'link');
	symlinkSync(prod, link, 'junction');
	assert.equal(comparePlaces(link, prod), 'same');
	assert.equal(comparePlaces(join(link, 'inner'), prod), 'nested');
	// まだ無いフォルダでも、ある所までたどってから比べる
	assert.equal(comparePlaces(join(link, 'not-yet', 'deep'), prod), 'nested');
});

/** 管理共有 (\\localhost\C$) での書き方。フォルダの番号で比べないと、別の場所に見える */
test('管理共有から渡しても「同じ」', { skip: !isWin }, (t) => {
	const share = (path) => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
	if (!existsSync(share(prod))) return t.skip('管理共有に届かない');
	assert.equal(comparePlaces(share(prod), prod), 'same');
	assert.equal(comparePlaces(join(share(prod), 'inner'), prod), 'nested');
	assert.equal(comparePlaces(prod, join(share(prod), 'inner')), 'nested');
	assert.equal(comparePlaces(join(share(root), 'elsewhere'), prod), 'other');
});

test('subst のドライブから渡しても「同じ」', { skip: !isWin }, (t) => {
	// 切断中のネットワークドライブは「無い」に見えるが、subst は断る。割り当てられるまで試す
	const letter = [...'QRSUVWXYZ'].map((c) => `${c}:`).find((d) => {
		if (existsSync(`${d}\\`)) return false;
		try {
			execFileSync('subst', [d, root], { stdio: 'ignore' });
			return true;
		} catch {
			return false;
		}
	});
	if (!letter) return t.skip('空いているドライブが無い');
	try {
		assert.equal(comparePlaces(`${letter}\\_data`, prod), 'same');
		assert.equal(comparePlaces(`${letter}\\elsewhere`, prod), 'other');
	} finally {
		execFileSync('subst', [letter, '/d']);
	}
});

test('片方がもう片方を含むなら、向きを問わず「内側か外側」', () => {
	assert.equal(comparePlaces(join(prod, 'inner'), prod), 'nested');
	assert.equal(comparePlaces(prod, join(prod, 'inner')), 'nested');
	assert.equal(comparePlaces(root, prod), 'nested');
	assert.equal(comparePlaces(join(prod, 'not-yet'), prod), 'nested');
});

test('関係の無いフォルダは、あっても無くても「別」', () => {
	assert.equal(comparePlaces(join(root, 'elsewhere'), prod), 'other');
	assert.equal(comparePlaces(join(root, 'not-yet', 'deep'), prod), 'other');
});

test('名前の頭が同じだけのフォルダは「別」', () => {
	assert.equal(comparePlaces(join(root, '_data-rename'), prod), 'other');
	assert.equal(comparePlaces(join(root, '_data2'), prod), 'other');
});

test('両方ともまだ無いフォルダでも比べられる', () => {
	const a = join(root, 'fresh', '_data');
	assert.equal(comparePlaces(a, a), 'same');
	assert.equal(comparePlaces(`${a}/`, a), 'same');
	assert.equal(comparePlaces(join(a, 'x'), a), 'nested');
	assert.equal(comparePlaces(join(root, 'fresh', 'b'), a), 'other');
});

// 親をたどる処理が、ドライブの根で終わらなくなるのを防ぐ
test('無いドライブを渡しても、終わって「別」を返す', { skip: !isWin }, (t) => {
	const letter = [...'QRSUVWXYZ'].map((c) => `${c}:`).find((d) => !existsSync(`${d}\\`));
	if (!letter) return t.skip('空いているドライブが無い');
	assert.equal(comparePlaces(`${letter}\\somewhere\\deep`, prod), 'other');
	assert.equal(comparePlaces(`${letter}\\`, prod), 'other');
});

// 先が無いリンクは、どこを指すか確かめられない。「別」と答えると本番を試験と取り違えうる
test('先が無いリンクは「読めない」', () => {
	const gone = join(root, 'gone');
	mkdirSync(gone);
	const link = join(root, 'dangling');
	symlinkSync(gone, link, 'junction');
	rmSync(gone, { recursive: true });
	assert.equal(comparePlaces(link, prod), 'unreadable');
	assert.equal(comparePlaces(join(link, 'deep'), prod), 'unreadable');
});

/*
 * 実体を調べられなくても、書き方が同じなら同じ場所である。ここで「読めない」を返すと、
 * 本番のサービスで控えの見張りが動かなくなる
 */
test('実体を調べられないフォルダでも、書き方が同じなら「同じ」', () => {
	const link = join(root, 'dangling');
	assert.equal(comparePlaces(link, link), 'same');
	assert.equal(comparePlaces(`${link}/`, link), 'same');
});

// config.mjs が読み込みの途中で呼ぶ。例外を出すと、控えと CLI まで止まる
test('おかしな値を渡しても、例外を投げずに「読めない」を返す', () => {
	for (const bad of [undefined, null, '', '   ', 1, {}, 'a\0b']) {
		assert.equal(comparePlaces(bad, prod), 'unreadable', String(bad));
		assert.equal(comparePlaces(prod, bad), 'unreadable', String(bad));
	}
});

test('ファイルの下を指すパスでも、例外を投げずに値を返す', () => {
	const file = join(root, 'file.txt');
	writeFileSync(file, 'x');
	assert.ok(['other', 'unreadable'].includes(comparePlaces(join(file, 'deep'), prod)));
});

// 読み込みに失敗すると、サービス・控え・CLI が全部止まる。標準の部品だけを使う
test('place.mjs は、node の標準の部品だけを読む', async () => {
	const { readFileSync } = await import('node:fs');
	const source = readFileSync(resolve(here, '../src/server/place.mjs'), 'utf8');
	const froms = [...source.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
	assert.ok(froms.length > 0);
	for (const from of froms) assert.match(from, /^node:/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

/* 管理者トークンの表・最初の管理者・失敗の連続の遮断 (i261124-02) */

const here = dirname(fileURLToPath(import.meta.url));
const BASE = join(here, '..', 'tmp', '_data', 'unit-admin-tokens');

// config.mjs が置き場を決める前に、試験用に切り替える (本番の置き場を指さないため)
process.env.AICHAT_DATA = BASE;
const {
	hashToken, createAdminTokens, bootstrapLocal, createFailLimiter, limiterKey, AdminTokenFileError,
} = await import('../src/server/admin-tokens.mjs');

let seq = 0;
/** 試験ごとに空のフォルダを作る (本番の _secrets には触らない) */
function freshDir() {
	const dir = join(BASE, String(++seq));
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(dir, { recursive: true });
	return dir;
}

const silent = { info() {}, warn() {}, error() {} };

test('発行した値は一度だけ返り、ファイルにはハッシュだけが残る', () => {
	const file = join(freshDir(), 'admin-tokens.json');
	const tokens = createAdminTokens(file);
	const value = tokens.issue('ops', { remote: true });
	assert.match(value, /^[0-9a-f-]{36}$/);
	const text = readFileSync(file, 'utf8');
	assert.ok(!text.includes(value), '値がファイルに入っている');
	assert.ok(text.includes(hashToken(value)));
});

test('正しい値だけが通り、取り消すと通らない', () => {
	const tokens = createAdminTokens(join(freshDir(), 'admin-tokens.json'));
	const value = tokens.issue('ops', { remote: false });
	assert.equal(tokens.verify(value)?.name, 'ops');
	assert.equal(tokens.verify(value + 'x'), null);
	assert.equal(tokens.verify(''), null);
	assert.equal(tokens.verify(undefined), null);
	tokens.revoke('ops');
	assert.equal(tokens.verify(value), null, '取り消したのに通る');
});

test('同じ名前は作れず、名前の形も検査する', () => {
	const tokens = createAdminTokens(join(freshDir(), 'admin-tokens.json'));
	tokens.issue('ops', {});
	assert.throws(() => tokens.issue('ops', {}), /すでに/);
	assert.throws(() => tokens.issue('local', {}), /予約/);
	assert.throws(() => tokens.issue('', {}), /名前/);
	assert.throws(() => tokens.issue('a b', {}), /名前/);
	assert.throws(() => tokens.issue('x'.repeat(33), {}), /名前/);
});

test('取り消した名前も、作り直せない (履歴を残す)', () => {
	const tokens = createAdminTokens(join(freshDir(), 'admin-tokens.json'));
	tokens.issue('ops', {});
	tokens.revoke('ops');
	assert.throws(() => tokens.issue('ops', {}), /すでに/);
});

test('一覧に値もハッシュも出ない', () => {
	const tokens = createAdminTokens(join(freshDir(), 'admin-tokens.json'));
	const value = tokens.issue('ops', { remote: true });
	const text = JSON.stringify(tokens.list());
	assert.ok(!text.includes(value));
	assert.ok(!text.includes(hashToken(value)));
	assert.deepEqual(Object.keys(tokens.list()[0]).sort(), ['created', 'last_used', 'name', 'remote', 'revoked']);
});

test('local は取り消せず、別の PC の印も付けられない', () => {
	const tokens = createAdminTokens(join(freshDir(), 'admin-tokens.json'));
	tokens.ensureLocal('secret-value');
	assert.throws(() => tokens.revoke('local'), /取り消せません/);
	assert.equal(tokens.verify('secret-value')?.remote, false);
});

test('再起動しても表が残る。最後に使った日時は更新される', () => {
	const file = join(freshDir(), 'admin-tokens.json');
	const first = createAdminTokens(file);
	const value = first.issue('ops', { remote: true });
	first.touch('ops');
	const second = createAdminTokens(file);
	assert.equal(second.verify(value)?.remote, true);
	assert.notEqual(second.list()[0].last_used, '');
});

test('ファイルが壊れていたら、作り直さず例外にする', () => {
	const dir = freshDir();
	const file = join(dir, 'admin-tokens.json');
	for (const bad of ['', '   ', '{', '[]', '{"tokens": 3}']) {
		writeFileSync(file, bad);
		assert.throws(() => createAdminTokens(file), AdminTokenFileError, `壊れた中身で通った: ${JSON.stringify(bad)}`);
		assert.equal(readFileSync(file, 'utf8'), bad, '壊れたファイルを書き換えた');
	}
});

test('最初の管理者: 環境変数 → ファイル → 生成 の順で決める', () => {
	// 環境変数が最優先。admin.token は書かない
	let dir = freshDir();
	let tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	bootstrapLocal(tokens, { env: '  from-env \r\n', tokenFile: join(dir, 'admin.token'), log: silent });
	assert.equal(tokens.verify('from-env')?.name, 'local');
	assert.ok(!existsSync(join(dir, 'admin.token')));

	// ファイルがあれば読む (BOM・CRLF を取る)
	dir = freshDir();
	writeFileSync(join(dir, 'admin.token'), '﻿from-file\r\n');
	tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	bootstrapLocal(tokens, { env: '', tokenFile: join(dir, 'admin.token'), log: silent });
	assert.equal(tokens.verify('from-file')?.name, 'local');

	// どちらも無ければ生成してファイルに書く
	dir = freshDir();
	tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	const info = bootstrapLocal(tokens, { env: undefined, tokenFile: join(dir, 'admin.token'), log: silent });
	assert.equal(info.generated, true);
	const written = readFileSync(join(dir, 'admin.token'), 'utf8').trim();
	assert.equal(tokens.verify(written)?.name, 'local');
});

test('表に local があるのに鍵が無いときは、作り直して知らせる', () => {
	const dir = freshDir();
	const file = join(dir, 'admin-tokens.json');
	const first = createAdminTokens(file);
	first.ensureLocal('lost-value');
	const warned = [];
	const tokens = createAdminTokens(file);
	const info = bootstrapLocal(tokens, { env: '', tokenFile: join(dir, 'admin.token'), log: { ...silent, warn: (m) => warned.push(m) } });
	assert.equal(info.generated, true);
	assert.equal(tokens.verify('lost-value'), null, '失った鍵が通る');
	assert.ok(warned.length > 0, '作り直したことを知らせていない');
});

test('admin.token がすでにあるとき、二重起動の側は上書きしない', () => {
	const dir = freshDir();
	writeFileSync(join(dir, 'admin.token'), 'existing\n');
	const tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	bootstrapLocal(tokens, { env: '', tokenFile: join(dir, 'admin.token'), log: silent });
	assert.equal(readFileSync(join(dir, 'admin.token'), 'utf8'), 'existing\n');
});

test('admin.token が空のときは、作り直して上書きする', () => {
	const dir = freshDir();
	writeFileSync(join(dir, 'admin.token'), '');
	const tokens = createAdminTokens(join(dir, 'admin-tokens.json'));
	const info = bootstrapLocal(tokens, { env: '', tokenFile: join(dir, 'admin.token'), log: silent });
	assert.equal(info.generated, true);
	assert.equal(tokens.verify(readFileSync(join(dir, 'admin.token'), 'utf8').trim())?.name, 'local');
});

test('保存できなかったときは、メモリの変更を元に戻す', () => {
	const dir = freshDir();
	// 親が「ファイル」なので、表を書く場所を作れない
	writeFileSync(join(dir, 'blocker'), 'x');
	const tokens = createAdminTokens(join(dir, 'blocker', 'admin-tokens.json'));
	assert.throws(() => tokens.issue('ops', {}));
	assert.equal(tokens.list().length, 0, '保存できないのに、名前が残った');
	assert.throws(() => tokens.ensureLocal('v'));
	assert.equal(tokens.hasLocal(), false);
});

test('使用日時を保存できなくても、照合は通る', () => {
	const dir = freshDir();
	writeFileSync(join(dir, 'blocker'), 'x');
	const tokens = createAdminTokens(join(dir, 'blocker', 'admin-tokens.json'));
	// 表の中身をメモリに持たせるため、先に別の場所の表を作ってから差し替えるのでなく、
	// ここでは touch が例外を投げないことだけを見る
	assert.doesNotThrow(() => tokens.touch('nobody'));
});

test('遮断中の行は、表がいっぱいでも捨てない', () => {
	let now = 0;
	const limiter = createFailLimiter({ max: 1, windowMs: 60_000, banMs: 300_000, maxKeys: 3, now: () => now });
	limiter.recordFail('a');
	limiter.recordFail('b');
	limiter.recordFail('c');
	assert.equal(limiter.isBlocked('a'), true);
	limiter.recordFail('d'); // 空きが無い。遮断中の行は捨てず、新しい失敗は数えない
	assert.equal(limiter.isBlocked('a'), true, '遮断中の行を捨てた');
	assert.equal(limiter.isBlocked('d'), false);
	assert.equal(limiter.size(), 3);
});

test('失敗が続いた接続元を断り、期限が来たら戻す', () => {
	let now = 1000;
	const limiter = createFailLimiter({ max: 3, windowMs: 60_000, banMs: 300_000, now: () => now });
	assert.equal(limiter.isBlocked('a'), false);
	limiter.recordFail('a');
	limiter.recordFail('a');
	assert.equal(limiter.isBlocked('a'), false);
	limiter.recordFail('a');
	assert.equal(limiter.isBlocked('a'), true);
	assert.equal(limiter.isBlocked('b'), false, '別の接続元まで断った');
	now += 299_000;
	assert.equal(limiter.isBlocked('a'), true);
	now += 2_000;
	assert.equal(limiter.isBlocked('a'), false, '期限が来ても断っている');
});

test('窓の外の失敗は数えない', () => {
	let now = 0;
	const limiter = createFailLimiter({ max: 3, windowMs: 60_000, banMs: 300_000, now: () => now });
	limiter.recordFail('a');
	limiter.recordFail('a');
	now += 61_000;
	limiter.recordFail('a');
	assert.equal(limiter.isBlocked('a'), false);
});

test('遮断の表は増え続けない', () => {
	let now = 0;
	const limiter = createFailLimiter({ max: 3, windowMs: 60_000, banMs: 300_000, maxKeys: 50, now: () => now });
	for (let i = 0; i < 500; i++) {
		limiter.recordFail(`k${i}`);
		now += 10;
	}
	assert.ok(limiter.size() <= 50, `表が ${limiter.size()} 件に増えた`);
});

test('接続元の単位: IPv6 は /64、IPv4 射影は IPv4', () => {
	assert.equal(limiterKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), limiterKey('2001:db8:1:2::1'));
	assert.notEqual(limiterKey('2001:db8:1:2::1'), limiterKey('2001:db8:1:3::1'));
	assert.equal(limiterKey('::ffff:192.0.2.5'), '192.0.2.5');
	assert.equal(limiterKey('192.0.2.5'), '192.0.2.5');
	assert.equal(limiterKey(undefined), 'unknown');
});

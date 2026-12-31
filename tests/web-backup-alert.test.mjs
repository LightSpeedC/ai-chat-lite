import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { alertText, createBackupAlert, INPUT_PAUSE_MS } from '../src/web/js/backup-alert.js';

/*
 * 控えが古いときの、画面の帯と dialog (i261227-02、決定 80-D・81-A)。
 *
 * 要素・時計・送り先を差し替え、ブラウザなしで「いつ出すか」を確かめる。
 * 見た目と、実際の focus の動きは、画面の試験で見る。
 */
const HOUR = 3600 * 1000;
const at = (text) => Date.parse(`${text.replaceAll('/', '-').replace(' ', 'T')}:00+09:00`);
const NEWEST = at('2026/12/27 14:00');
const latest = { kind: 'latest', label: '最新', reason: 'old', newest: NEWEST };
const weekly = { kind: 'weekly', label: '毎週', reason: 'old', newest: at('2026/12/10 00:02') };
const OLD = { date: '2026/12/27', alert: true, items: [latest] };
const FINE = { date: '2026/12/27', alert: false, items: [] };

describe('文面', () => {
	test('いつから増えていないかと、いまの経過を書く', () => {
		assert.equal(
			alertText(OLD, NEWEST + 5 * HOUR + 1000),
			'DB の控えが 12/27 14:00 から増えていません (5 時間)。サーバーの PC の、タスクスケジューラの「ai-chat-lite」を確かめてください。'
		);
	});

	test('毎日・毎週・毎月は、どの控えかを書いて並べる', () => {
		const text = alertText({ ...OLD, items: [latest, weekly] }, at('2026/12/27 19:00'));
		assert.match(text, /DB の控えが 12\/27 14:00 から増えていません \(5 時間\)。毎週の控えが 12\/10 00:02 から増えていません \(17 日\)。/);
	});

	test('1 本も無い・読めないを、分けて書く', () => {
		assert.match(alertText({ ...OLD, items: [{ ...latest, reason: 'none', newest: null }] }, 0), /DB の控えが 1 本もありません。/);
		assert.match(alertText({ ...OLD, items: [{ kind: 'hourly', label: '毎時', reason: 'unreadable', newest: null }] }, 0), /毎時の控えの置き場を読めません。/);
	});

	test('古いものが無ければ空', () => assert.equal(alertText(FINE, 0), ''));
});

function setup({ stored = {}, focused = true } = {}) {
	const page = {
		now: at('2026/12/27 19:00'), focused, otherDialog: false, composing: false, lastInput: -Infinity,
		band: '', open: false, opened: 0, sent: 0, sendFails: false, storage: { ...stored }, later: [],
	};
	page.alert = createBackupAlert({
		now: () => page.now,
		hasFocus: () => page.focused,
		isBusy: () => page.otherDialog || page.composing || page.now - page.lastInput < INPUT_PAUSE_MS,
		setBand: (text) => { page.band = text; },
		openDialog: () => { page.open = true; page.opened++; },
		closeDialog: () => { page.open = false; page.alert.onClosed(); },
		isOpen: () => page.open,
		send: async () => {
			if (page.sendFails) throw new Error('HTTP 503');
			page.sent++;
		},
		storage: {
			getItem: (k) => page.storage[k] ?? null,
			setItem: (k, v) => { page.storage[k] = v; },
		},
		later: (fn) => page.later.push(fn),
	});
	/** 利用者が閉じる */
	page.userCloses = () => { page.open = false; page.alert.onClosed(); };
	/** 待っていた分を 1 回だけ動かす */
	page.runLater = () => { for (const fn of page.later.splice(0)) fn(); };
	return page;
}
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('いつ出すか', () => {
	test('古い間に focus が来たら出て、サーバへ 1 回知らせる', async () => {
		const p = setup({ focused: false });
		p.alert.update(OLD);
		assert.equal(p.open, false);
		assert.notEqual(p.band, '', '帯は focus を待たない');
		p.focused = true;
		p.alert.onFocus();
		await flush();
		assert.equal(p.open, true);
		assert.equal(p.sent, 1);
	});

	test('すでに focus がある間に古くなっても、出る', () => {
		const p = setup();
		p.alert.update(FINE);
		p.alert.update(OLD);
		assert.equal(p.open, true);
	});

	test('開いているときに、二重に開かない', () => {
		const p = setup();
		p.alert.update(OLD);
		p.alert.onFocus();
		p.alert.update({ ...OLD });
		assert.equal(p.opened, 1);
	});

	test('閉じたら、その日は出ない。読み直しても出ない。帯は残る', () => {
		const p = setup();
		p.alert.update(OLD);
		p.userCloses();
		p.alert.onFocus();
		assert.equal(p.opened, 1);
		assert.notEqual(p.band, '');

		const again = setup({ stored: p.storage });
		again.alert.update(OLD);
		assert.equal(again.opened, 0);
	});

	test('日付が変わると、また出て、また知らせる', async () => {
		const p = setup();
		p.alert.update(OLD);
		await flush();
		p.userCloses();
		p.alert.update({ ...OLD, date: '2026/12/28' });
		await flush();
		assert.equal(p.opened, 2);
		assert.equal(p.sent, 2);
	});

	test('控えが戻ったら帯が消え、dialog は自動で閉じ、閉じた日としては数えない', () => {
		const p = setup();
		p.alert.update(OLD);
		p.alert.update(FINE);
		assert.equal(p.open, false);
		assert.equal(p.band, '');
		// 同じ日にまた止まったら、もう一度出る
		p.alert.update(OLD);
		assert.equal(p.opened, 2);
	});

	test('毎日・毎週・毎月だけが古いときは、帯だけ (81-A)', () => {
		const p = setup();
		p.alert.update({ ...OLD, alert: false, items: [weekly] });
		assert.match(p.band, /毎週/);
		assert.equal(p.open, false);
	});

	test('ほかの dialog が開いている間は待ち、閉じた後に出る', () => {
		const p = setup();
		p.otherDialog = true;
		p.alert.update(OLD);
		p.runLater();
		assert.equal(p.open, false);
		p.otherDialog = false;
		p.runLater();
		assert.equal(p.open, true);
	});

	// 打っている途中で開くと、Enter で読まずに閉じたり、日本語の変換が切れたりする
	test('変換中と、打った直後は待つ', () => {
		const p = setup();
		p.composing = true;
		p.alert.update(OLD);
		assert.equal(p.open, false);
		p.composing = false;
		p.lastInput = p.now;
		p.runLater();
		assert.equal(p.open, false);
		p.now += INPUT_PAUSE_MS;
		p.runLater();
		assert.equal(p.open, true);
	});

	test('待っている間に focus が無くなったら、出さない', () => {
		const p = setup();
		p.otherDialog = true;
		p.alert.update(OLD);
		p.focused = false;
		p.otherDialog = false;
		p.runLater();
		assert.equal(p.open, false);
		assert.equal(p.later.length, 0, '待ち続けない');
	});

	test('待ちは 1 つだけ', () => {
		const p = setup();
		p.otherDialog = true;
		p.alert.update(OLD);
		p.alert.onFocus();
		p.alert.onFocus();
		assert.equal(p.later.length, 1);
	});
});

describe('サーバへの知らせ', () => {
	test('届かなければ、閉じた後の focus で送り直す', async () => {
		const p = setup();
		p.sendFails = true;
		p.alert.update(OLD);
		await flush();
		p.userCloses();
		p.sendFails = false;
		p.alert.onFocus();
		await flush();
		assert.equal(p.sent, 1);
		p.alert.onFocus();
		await flush();
		assert.equal(p.sent, 1, '届いた後は送らない');
	});

	test('dialog を出していない日は、送らない', async () => {
		const p = setup({ focused: false });
		p.alert.update(OLD);
		p.alert.onFocus();
		await flush();
		assert.equal(p.sent, 0);
	});
});

// 取り込んでから再起動するまで、古いサーバは控えの状態を送ってこない
test('控えの状態が一度も来なければ、focus や時間の経過でも何も起きない', async () => {
	const p = setup();
	p.alert.onFocus();
	p.alert.refresh();
	await flush();
	assert.deepEqual([p.band, p.opened, p.sent, p.later.length], ['', 0, 0, 0]);
});

test('覚える場所が使えなくても、開いている間は 1 日 1 回にする', () => {
	const p = setup();
	const broken = () => { throw new Error('使えません'); };
	p.alert = createBackupAlert({
		now: () => p.now, hasFocus: () => true, isBusy: () => false, setBand() {}, isOpen: () => p.open,
		openDialog: () => { p.open = true; p.opened++; }, closeDialog() {}, send: async () => {},
		storage: { getItem: broken, setItem: broken }, later() {},
	});
	p.alert.update(OLD);
	p.userCloses();
	p.alert.onFocus();
	assert.equal(p.opened, 1);
});

// 帰った後に開いたままだと、毎晩 0 時に全プロジェクトの待受けを起こす
test('開いたまま日が変わっても、focus が無い間は知らせず、戻った focus で知らせる', async () => {
	const p = setup();
	p.alert.update(OLD);
	await flush();
	p.focused = false;
	p.alert.update({ ...OLD, date: '2026/12/28' });
	await flush();
	assert.equal(p.sent, 1);
	p.focused = true;
	p.alert.onFocus();
	await flush();
	assert.equal(p.sent, 2);
});

// 書き直すたびに、ログの欄が下端へ動き、帯が読み上げられる
test('文が変わらなければ、帯を書き直さない', () => {
	const p = setup();
	let writes = 0;
	p.alert = createBackupAlert({
		now: () => p.now, hasFocus: () => false, isBusy: () => false, setBand: () => { writes++; },
		isOpen: () => false, openDialog() {}, closeDialog() {}, send: async () => {},
		storage: { getItem: () => null, setItem() {} }, later() {},
	});
	p.alert.update(FINE);
	p.alert.refresh();
	assert.equal(writes, 0, '控えが正常な間は触らない');
	p.alert.update(OLD);
	p.alert.refresh();
	p.alert.refresh();
	assert.equal(writes, 1);
	p.alert.update(FINE);
	assert.equal(writes, 2);
});

test('経過の時間は、開いたままでも進む', () => {
	const p = setup();
	p.alert.update(OLD);
	assert.match(p.band, /\(5 時間\)/);
	p.now += HOUR;
	p.alert.refresh();
	assert.match(p.band, /\(6 時間\)/);
});

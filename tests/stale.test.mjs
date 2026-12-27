/*
 * 参加・離脱の行を画面から外す判定。
 *
 * 【なぜ画面だけで外すのか】
 * DB からは消さない。recent と dump では引き続き読める。画面では、誰がいるかは
 * 在席の印の色で分かるので、出入りの行は要らない (i261227-07 の決定 70-A)。
 *
 * 【なぜ join と leave だけなのか】
 * archive (片付けの知らせ)には戻すボタンが付いている。消すと戻す口が無くなる。
 * 発言 (say)は古くても会話そのものなので残す。
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { isStaleSystem } from '../src/web/js/stale.js';

test('参加・離脱は、新しさによらず出さない', () => {
	/*
	 * 以前は 12 時間より古いものだけを外していた。参加・離脱・オフライン・戻りの
	 * どれも、種類は join か leave である。
	 */
	for (const kind of ['join', 'leave']) {
		for (const at of ['2020/01/01 00:00:00.000', '2026/12/27 12:00:00.000', '2099/12/31 23:59:59.999']) {
			assert.equal(isStaleSystem({ msg_kind: kind, sent_at: at }), true, `${kind} ${at}`);
		}
	}
});

describe('ほかの種別は消さない', () => {
	const OLD = '2020/01/01 00:00:00.000';

	test('古い say も出す', () => {
		// 会話そのものなので、いつまでも残す
		assert.equal(isStaleSystem({ msg_kind: 'say', sent_at: OLD }), false);
	});

	test('古い archive も出す', () => {
		// 戻すボタンが付いている。消すと戻す口が無くなる
		assert.equal(isStaleSystem({ msg_kind: 'archive', sent_at: OLD }), false);
	});

	test('古い notice も出す', () => {
		assert.equal(isStaleSystem({ msg_kind: 'notice', sent_at: OLD }), false);
	});
});

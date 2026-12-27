/*
 * 画面の印の決め方 (i261227-07 の段 1)。
 *
 * 色はサーバーの activity で決める。画面のファイルは要求のたびに読まれるので、
 * 反映の途中では、新しい画面が古いサーバーに繋がることがある。activity が無いときは
 * status で決め、印が消えないようにする。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'web');
const load = () => import('../src/web/js/activity.js');

test('activity があれば、それで決める', async () => {
	const { activityOf } = await load();
	assert.equal(activityOf({ status: 'online', activity: 'waiting' }), 'waiting');
	assert.equal(activityOf({ status: 'grace', activity: 'working' }), 'working');
	assert.equal(activityOf({ status: 'grace', activity: 'lost' }), 'lost');
	assert.equal(activityOf({ status: 'offline', activity: 'offline' }), 'offline');
});

test('activity が無い古いサーバーでは、status で決める', async () => {
	const { activityOf } = await load();
	assert.equal(activityOf({ status: 'online' }), 'waiting');
	assert.equal(activityOf({ status: 'grace' }), 'lost');
	assert.equal(activityOf({ status: 'offline' }), 'offline');
});

test('知らない activity は status で決める。どちらも知らなければオフライン', async () => {
	const { activityOf } = await load();
	// 状態を増やしたサーバーに、古い画面が繋がったとき
	assert.equal(activityOf({ status: 'online', activity: 'まだ無い状態' }), 'waiting');
	assert.equal(activityOf({ status: 'まだ無い状態' }), 'offline');
	assert.equal(activityOf({ activity: 'toString', status: 'constructor' }), 'offline');
	assert.equal(activityOf(undefined), 'offline');
});

test('4 つの状態に、語と印の色と凡例が揃っている', async () => {
	const { ACTIVITY_LABEL } = await load();
	assert.deepEqual(ACTIVITY_LABEL, {
		waiting: '待受け中',
		working: '作業中',
		lost: '一時切断',
		offline: 'オフライン',
	});

	const css = readFileSync(join(WEB, 'css', 'chat.css'), 'utf8');
	const html = readFileSync(join(WEB, 'index.html'), 'utf8');
	const legend = /<p class="legend">([\s\S]*?)<\/p>/.exec(html)[1];
	for (const [activity, label] of Object.entries(ACTIVITY_LABEL)) {
		assert.match(css, new RegExp(`\\.mark\\.${activity}\\b`), `${activity} の色が無い`);
		assert.match(legend, new RegExp(`<span class="mark ${activity}"></span>${label}`), `${activity} の凡例が無い`);
	}
});

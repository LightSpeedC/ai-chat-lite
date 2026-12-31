import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	parseBackupTime, readBackups, judgeBackup, createBackupWatch, whyNotWatching, publicBody, CHECK_MS,
} from '../src/server/backup-watch.mjs';

/*
 * 本番の DB の控えが増えなくなったら知らせる (i261227-02)。
 *
 * 2026/11/08 から 12/27 まで控えが止まっていたのに、誰も気づかなかった。
 * 時刻・一覧・投稿を差し替え、本番の _backup/ と DB には触れずに確かめる。
 */
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** JST の日時 (2026/12/27 14:00) をミリ秒にする */
const at = (text) => Date.parse(`${text.replaceAll('/', '-').replace(' ', 'T')}:00+09:00`);
/** その時刻に取った控え */
const file = (ms, size = 100) => {
	const digits = new Date(ms + 9 * HOUR).toISOString().replace(/\D/g, '');
	return { name: `chat-${digits.slice(0, 8)}-${digits.slice(8, 14)}.db.zip`, size };
};
const ok = (...files) => ({ status: 'ok', files });
const MISSING = { status: 'missing', files: [] };
const UNREADABLE = { status: 'unreadable', files: [] };

/** 毎日・毎週・毎月は、古くはないが「最新」にもならない 2 日前にして、毎時だけを変える */
const readings = (hourly, now, rest = {}) => ({
	hourly,
	daily: ok(file(now - 2 * DAY)),
	weekly: ok(file(now - 2 * DAY)),
	monthly: ok(file(now - 2 * DAY)),
	...rest,
});
const NO_REST = { daily: MISSING, weekly: ok(), monthly: MISSING };

const NOW = at('2026/12/27 17:00');
const judgeAll = (hourly, awakeMs, rest) => judgeBackup({ readings: readings(hourly, NOW, rest), now: NOW, awakeMs });
const judgeLatest = (...args) => judgeAll(...args).latest;

describe('控えの日時は、名前から読む', () => {
	test('名前の日時を JST として読む', () => {
		assert.equal(parseBackupTime('chat-20261227-140000.db.zip'), at('2026/12/27 14:00'));
		assert.equal(parseBackupTime('chat-20261227-140000.db'), at('2026/12/27 14:00'));
	});

	test('控えでない名前と、実在しない日時は読まない', () => {
		for (const name of [
			'chat-20261399-140000.db.zip', 'chat-20260230-140000.db.zip', 'chat-20261227-250000.db.zip',
			'chat-20261227.db.zip', 'other.txt', 'chat-20261227-140000.db.zip.tmp',
		]) assert.equal(parseBackupTime(name), null, name);
	});
});

describe('「古い」の決め方', () => {
	test('2 時間 59 分は古くない。3 時間を超え、90 分動いていれば古い', () => {
		assert.equal(judgeLatest(ok(file(NOW - 3 * HOUR + MIN)), 5 * HOUR).verdict, 'fresh');
		assert.equal(judgeLatest(ok(file(NOW - 3 * HOUR)), 5 * HOUR).verdict, 'fresh');
		assert.equal(judgeLatest(ok(file(NOW - 3 * HOUR - MIN)), 90 * MIN).verdict, 'stale');
	});

	test('3 時間を超えても、動いて 89 分なら、まだ判定しない', () => {
		assert.equal(judgeLatest(ok(file(NOW - 3 * HOUR - MIN)), 89 * MIN).verdict, 'pending');
	});

	test('24 時間を超えたら、30 分で古い。29 分ではまだ判定しない', () => {
		assert.equal(judgeLatest(ok(file(NOW - DAY - MIN)), 30 * MIN).verdict, 'stale');
		assert.equal(judgeLatest(ok(file(NOW - DAY - MIN)), 29 * MIN).verdict, 'pending');
	});

	// 86-B。毎時だけが止まっても、毎日の控えが取れた直後は「古い」としない
	test('「最新」は、毎時・毎日・毎週・毎月の全部で一番新しい控えで見る (86-B)', () => {
		for (const kind of ['daily', 'weekly', 'monthly']) {
			const old = ok(file(NOW - 5 * HOUR));
			const fresh = judgeLatest(old, DAY, { [kind]: ok(file(NOW - HOUR)) });
			assert.deepEqual([fresh.verdict, fresh.newest], ['fresh', NOW - HOUR], kind);
			const stale = judgeLatest(old, DAY, { [kind]: ok(file(NOW - 4 * HOUR)) });
			assert.deepEqual([stale.verdict, stale.newest], ['stale', NOW - 4 * HOUR], kind);
		}
	});

	test('毎時だけが古くても、毎時の行は出さない (86-B)', () => {
		assert.equal(judgeAll(ok(file(NOW - 5 * HOUR)), DAY, { daily: ok(file(NOW - HOUR)) }).hourly.verdict, 'fresh');
	});

	test('どこにも 1 本も無ければ「無い」。90 分たってから', () => {
		for (const r of [ok(), MISSING]) {
			const judged = judgeLatest(r, 90 * MIN, NO_REST);
			assert.deepEqual([judged.verdict, judged.reason], ['stale', 'none']);
			assert.equal(judgeLatest(r, 89 * MIN, NO_REST).verdict, 'pending');
		}
	});

	// 読めない毎時に新しい控えがあるかもしれない。ほかの区分の古い控えを「最新」と言い切らない
	test('毎時を読めないときは、「最新」を判定せず、毎時を「読めない」とする', () => {
		const judged = judgeAll(UNREADABLE, 90 * MIN);
		assert.equal(judged.latest.verdict, 'pending');
		assert.deepEqual([judged.hourly.verdict, judged.hourly.reason], ['stale', 'unreadable']);
		assert.equal(judgeAll(UNREADABLE, 89 * MIN).hourly.verdict, 'pending');
		assert.equal(judgeAll(UNREADABLE, DAY, NO_REST).latest.verdict, 'pending', '1 本も無いとも言わない');
		assert.equal(judgeAll(UNREADABLE, DAY, { daily: ok(file(NOW - HOUR)) }).latest.verdict, 'fresh');
	});

	test('毎日を読めなくても、毎時が止まっていれば「最新」は古い', () => {
		assert.equal(judgeLatest(ok(file(NOW - 5 * HOUR)), DAY, { daily: UNREADABLE }).verdict, 'stale');
	});

	test('大きさが 0 のものと、10 分より先の日時は数えない', () => {
		const old = file(NOW - 5 * HOUR);
		const judged = judgeAll(ok(old, file(NOW - MIN, 0), file(NOW + 11 * MIN)), 2 * HOUR);
		assert.equal(judged.latest.verdict, 'stale');
		assert.equal(judged.latest.newest, NOW - 5 * HOUR);
		assert.equal(judged.hourly.ignored.length, 2);
		assert.equal(judged.latest.ignored.length, 0, '同じ控えを 2 回ログに書かない');
		// 時計のわずかなずれは許す
		assert.equal(judgeLatest(ok(old, file(NOW + 9 * MIN)), 2 * HOUR).verdict, 'fresh');
	});

	test('毎日は 3 日、毎週は 10 日、毎月は 35 日を超えたら古い (81-A)', () => {
		for (const [kind, days] of [['daily', 3], ['weekly', 10], ['monthly', 35]]) {
			const judge = (ms, awakeMs) =>
				judgeBackup({ readings: readings(ok(file(NOW)), NOW, { [kind]: ok(file(ms)) }), now: NOW, awakeMs })[kind].verdict;
			assert.equal(judge(NOW - days * DAY, 2 * HOUR), 'fresh', kind);
			assert.equal(judge(NOW - days * DAY - MIN, 90 * MIN), 'stale', kind);
			// 連休明けの起動の直後は、取り戻しを待つ
			assert.equal(judge(NOW - days * DAY - MIN, 89 * MIN), 'pending', kind);
		}
	});

	// 新しく入れた環境では、毎月の 1 本目ができるまで最長 1 か月かかる
	test('毎日・毎週・毎月が 1 本も無いのは、古いとしない', () => {
		const judged = judgeBackup({
			readings: readings(ok(file(NOW)), NOW, { daily: MISSING, weekly: ok(), monthly: ok() }), now: NOW, awakeMs: DAY,
		});
		assert.deepEqual(['daily', 'weekly', 'monthly'].map((k) => judged[k].verdict), ['fresh', 'fresh', 'fresh']);
	});
});

/** 時計と一覧を差し替えた見張り */
function setup({ start = '2026/12/27 12:00', newest = start, ...options } = {}) {
	const world = {
		now: at(start), hourly: ok(file(at(newest))), rest: {},
		posted: [], logs: [], states: [], postedToday: false, readFails: null, postFails: null, askFails: null,
	};
	const add = (level) => (text) => world.logs.push([level, text]);
	world.watch = createBackupWatch({
		now: () => world.now,
		readBackups: () => {
			if (world.readFails) throw world.readFails;
			return readings(world.hourly, world.now, world.rest);
		},
		wasPostedToday: () => {
			if (world.askFails) throw world.askFails;
			return world.postedToday;
		},
		post: (body) => {
			if (world.postFails) throw world.postFails;
			world.posted.push(body);
		},
		onChange: (state) => world.states.push(state),
		log: { info: add('INFO'), warn: add('WARN'), error: add('ERROR') },
		...options,
	});
	/** 5 分ごとに見ながら、時刻を進める */
	world.runTo = (text) => {
		const end = at(text);
		while (world.now < end) {
			world.now = Math.min(end, world.now + CHECK_MS);
			world.watch.check();
		}
	};
	world.count = (level) => world.logs.filter(([l]) => l === level).length;
	world.watch.check();
	return world;
}

describe('見張り', () => {
	test('控えが増えている間は、何も出ない', () => {
		const w = setup();
		for (const hour of [13, 14, 15, 16]) {
			w.runTo(`2026/12/27 ${hour}:00`);
			w.hourly = ok(file(w.now));
		}
		assert.deepEqual(w.watch.state().items, []);
		assert.equal(w.count('WARN'), 0);
		assert.equal(w.posted.length, 0);
	});

	test('止まると、画面へ知らせ、WARN を 1 行書く。発言や時間だけでは public へ出ない', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		const state = w.watch.state();
		assert.equal(state.alert, true);
		assert.equal(state.date, '2026/12/27');
		assert.deepEqual(state.items, [{ kind: 'latest', label: '最新', reason: 'old', newest: at('2026/12/27 12:00') }]);
		assert.deepEqual(w.states.at(-1), state);
		assert.equal(w.count('WARN'), 1);
		assert.equal(w.posted.length, 0);
	});

	test('dialog を出した知らせが来たら、public へ 1 回だけ出る', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.watch.noteShown();
		w.watch.noteShown();
		w.runTo('2026/12/27 23:00');
		assert.equal(w.posted.length, 1);
		assert.match(w.posted[0], /^【控えの警告】/);
		assert.match(w.posted[0], /12\/27 12:00/);
	});

	test('古くないときに知らせが来ても、出ない', () => {
		const w = setup();
		w.runTo('2026/12/27 14:00');
		w.watch.noteShown();
		assert.equal(w.posted.length, 0);
	});

	test('出す直前に控えが増えていたら、出ない', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.hourly = ok(file(w.now));
		w.watch.noteShown();
		assert.equal(w.posted.length, 0);
		assert.deepEqual(w.watch.state().items, []);
	});

	test('focus が来ない日は、18:00 以降で 24 時間より古ければ出る', () => {
		const w = setup({ start: '2026/12/27 08:00', newest: '2026/12/26 17:00' });
		w.runTo('2026/12/27 17:55');
		assert.equal(w.posted.length, 0);
		w.runTo('2026/12/27 18:00');
		assert.equal(w.posted.length, 1);
	});

	test('18:00 でも、20 時間なら出ない。24 時間を超えた時点で出る', () => {
		const w = setup({ start: '2026/12/27 08:00', newest: '2026/12/26 22:00' });
		w.runTo('2026/12/27 21:55');
		assert.equal(w.posted.length, 0);
		w.runTo('2026/12/27 22:05');
		assert.equal(w.posted.length, 1);
	});

	test('日が変わると、もう 1 回出せる。日付は JST で数える', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.watch.noteShown();
		// UTC の日付が変わる 09:00 JST をまたいでも、同じ日なら出ない
		w.runTo('2026/12/28 00:05');
		assert.equal(w.watch.state().date, '2026/12/28');
		w.watch.noteShown();
		assert.equal(w.posted.length, 2);
		w.runTo('2026/12/28 09:05');
		w.watch.noteShown();
		assert.equal(w.posted.length, 2);
	});

	// 作り直した (再起動した) 後でも、public の記録を見て 2 回目を出さない
	test('今日の分がすでに public にあれば、出さない', () => {
		const w = setup();
		w.postedToday = true;
		w.runTo('2026/12/27 17:00');
		w.watch.noteShown();
		assert.equal(w.posted.length, 0);
	});

	test('続く間のログは 1 日 1 行。戻ったら INFO が 1 行で、public には出ない', () => {
		const w = setup();
		w.runTo('2026/12/27 23:55');
		assert.equal(w.count('WARN'), 1);
		w.runTo('2026/12/28 12:00');
		assert.equal(w.count('WARN'), 2);
		const infos = w.count('INFO');
		w.hourly = ok(file(w.now));
		w.watch.check();
		w.watch.check();
		assert.equal(w.count('INFO'), infos + 1);
		assert.deepEqual(w.watch.state().items, []);
		assert.equal(w.watch.state().alert, false);
		assert.equal(w.posted.length, 0);
	});

	test('前の回から 10 分より空いたら、動いている時間を数え直す', () => {
		const w = setup({ start: '2026/12/27 12:00' });
		w.runTo('2026/12/27 13:00');
		// 休止して、翌朝に戻る
		w.now = at('2026/12/27 23:00');
		w.watch.check();
		w.runTo('2026/12/28 00:25');
		assert.deepEqual(w.watch.state().items, []);
		w.runTo('2026/12/28 00:35');
		assert.equal(w.watch.state().items.length, 1);
	});

	// 数え直しで「古くない」に倒すと、帯が消えて「戻った」と書いてしまう
	test('古い間に休止から戻っても、帯は残り、「戻った」と書かない', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		const infos = w.count('INFO');
		w.now = at('2026/12/27 21:00');
		w.watch.check();
		assert.equal(w.watch.state().items.length, 1);
		assert.equal(w.count('INFO'), infos);
	});

	// 86-B で選んだ動き。毎晩いったん消え、3 時間を過ぎるとまた出る
	test('毎時だけが止まると、毎日の控えで警告が消え、3 時間を過ぎるとまた出る (86-B)', () => {
		const w = setup();
		w.runTo('2026/12/28 00:00');
		assert.equal(w.watch.state().alert, true);
		w.rest = { daily: ok(file(at('2026/12/28 00:01'))) };
		w.runTo('2026/12/28 00:05');
		assert.equal(w.watch.state().alert, false);
		assert.deepEqual(w.watch.state().items, []);
		w.runTo('2026/12/28 03:00');
		assert.equal(w.watch.state().alert, false);
		w.runTo('2026/12/28 03:05');
		assert.deepEqual(w.watch.state().items.map((i) => [i.kind, i.newest]), [['latest', at('2026/12/28 00:01')]]);
		w.watch.noteShown();
		assert.match(w.posted.at(-1), /12\/28 00:01/);
	});

	test('毎日・毎週・毎月だけが古いときは、画面とログだけ。dialog と public には出さない (81-A)', () => {
		const w = setup({ start: '2026/12/27 12:00' });
		w.rest = { weekly: ok(file(at('2026/12/10 00:02'))), monthly: ok(file(at('2026/11/01 00:03'))) };
		for (const hour of ['13:00', '14:00', '15:00', '16:00', '17:00', '18:00', '19:00']) {
			w.runTo(`2026/12/27 ${hour}`);
			w.hourly = ok(file(w.now));
		}
		w.watch.noteShown();
		const state = w.watch.state();
		assert.deepEqual(state.items.map((i) => i.kind), ['weekly', 'monthly']);
		assert.equal(state.alert, false);
		assert.equal(w.count('WARN'), 1, 'まとめて 1 行');
		assert.equal(w.posted.length, 0);
	});

	test('置き場を読めないときは、画面とログだけ', () => {
		const w = setup();
		w.hourly = UNREADABLE;
		w.runTo('2026/12/27 19:00');
		w.watch.noteShown();
		assert.equal(w.watch.state().items[0].reason, 'unreadable');
		assert.equal(w.watch.state().alert, false);
		assert.equal(w.posted.length, 0);
	});

	// 世代整理やウイルス対策が掴んだだけで、全プロジェクトの待受けを起こさない
	test('読めない・無いは、90 分続くまで古いとしない', () => {
		for (const hourly of [UNREADABLE, MISSING]) {
			const w = setup();
			const fresh = () => ok(file(w.now));
			for (const hour of [14, 16, 18]) {
				w.runTo(`2026/12/27 ${hour}:00`);
				w.hourly = fresh();
			}
			w.hourly = hourly;
			w.runTo('2026/12/27 19:25');
			assert.deepEqual(w.watch.state().items, []);
			assert.equal(w.count('WARN'), 0);
			w.runTo('2026/12/27 19:40');
			const { items, alert } = w.watch.state();
			assert.deepEqual([items.map((i) => i.kind), alert], hourly === MISSING ? [['latest'], true] : [['hourly'], false]);
		}
	});

	// 毎時が止まり、毎日の控えで警告が消えている夜 (86-B)。毎日が見えないと、「最新」が前日の毎時へ戻る
	test('「最新」が前より古い控えへ戻った回は、90 分続くまで古いとしない', () => {
		for (const daily of [UNREADABLE, MISSING]) {
			const w = setup();
			w.runTo('2026/12/28 00:00');
			const good = { daily: ok(file(at('2026/12/28 00:01'))) };
			w.rest = good;
			w.runTo('2026/12/28 00:30');
			assert.deepEqual(w.watch.state().items, []);
			const warns = w.count('WARN');
			w.rest = { daily };
			w.runTo('2026/12/28 00:35');
			w.watch.noteShown();
			assert.deepEqual(w.watch.state().items, []);
			w.rest = good;
			w.runTo('2026/12/28 00:40');
			assert.equal(w.count('WARN'), warns);
			assert.equal(w.posted.length, 0);
			// 1 回戻ると数え直す。続けば知らせる
			w.rest = { daily };
			w.runTo('2026/12/28 02:10');
			assert.equal(w.watch.state().alert, false);
			w.runTo('2026/12/28 02:20');
			assert.equal(w.watch.state().alert, true);
		}
	});

	test('毎時の置き場が消えても、最後の控えから 3 時間で知らせる。90 分を足さない', () => {
		const w = setup();
		w.rest = { daily: ok(file(at('2026/12/27 11:00'))) };
		w.hourly = MISSING;
		w.runTo('2026/12/27 13:55');
		assert.equal(w.watch.state().alert, false);
		w.runTo('2026/12/27 14:05');
		assert.equal(w.watch.state().alert, true);
	});

	test('警告の途中で毎時を読めなくなったら、警告は続き、読めないことも並べる', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.hourly = UNREADABLE;
		w.runTo('2026/12/27 19:00');
		assert.equal(w.watch.state().alert, true);
		assert.deepEqual(w.watch.state().items.map((i) => [i.kind, i.reason]), [['latest', 'old'], ['hourly', 'unreadable']]);
		w.watch.noteShown();
		assert.equal(w.posted.length, 0, '読めない間は、判定できるまで public へ出さない');
	});

	// 読めるようになっただけで、控えが増えたとは限らない
	test('読めなかった置き場が読めたときは、「控えが戻った」と書かない', () => {
		const w = setup();
		w.hourly = UNREADABLE;
		w.rest = { daily: ok(file(at('2026/12/27 12:00'))) };
		w.runTo('2026/12/27 14:00');
		assert.deepEqual(w.watch.state().items.map((i) => i.kind), ['hourly']);
		w.hourly = ok(file(at('2026/12/27 12:00')));
		w.runTo('2026/12/27 14:05');
		assert.match(w.logs.at(-1)[1], /置き場を読めるようになりました: 毎時/);
		assert.ok(!w.logs.some(([, text]) => /控えが戻りました/.test(text)));
	});

	test('警告の途中で 1 回読めなくても、dialog を閉じず、「戻った」と書かない', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		const { hourly } = w;
		const infos = w.count('INFO');
		w.hourly = UNREADABLE;
		w.runTo('2026/12/27 17:05');
		assert.equal(w.watch.state().alert, true);
		w.hourly = hourly;
		w.runTo('2026/12/27 17:10');
		assert.equal(w.count('WARN'), 1);
		assert.equal(w.count('INFO'), infos);
	});

	// ログオフ中に古くなり、戻った直後に画面を見る場面。10 分ほどで控えが取れる
	test('休止から戻った直後は、dialog を出しても、判定できるまで public へ出さない', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.now = at('2026/12/27 21:00');
		w.watch.noteShown();
		assert.equal(w.watch.state().alert, true);
		assert.equal(w.posted.length, 0);
		w.runTo('2026/12/27 21:10');
		w.hourly = ok(file(w.now));
		w.runTo('2026/12/27 23:50');
		assert.equal(w.posted.length, 0);
	});

	test('休止から戻っても控えが取れなければ、判定できた回で public へ出す', () => {
		const w = setup();
		w.runTo('2026/12/27 17:00');
		w.now = at('2026/12/27 20:00');
		w.watch.noteShown();
		w.runTo('2026/12/27 21:25');
		assert.equal(w.posted.length, 0);
		w.runTo('2026/12/27 21:30');
		assert.equal(w.posted.length, 1);
	});

	test('毎時が戻り、毎週が古いままなら、戻った分だけを INFO で書く', () => {
		const w = setup();
		w.rest = { weekly: ok(file(at('2026/12/10 00:02'))) };
		w.runTo('2026/12/27 17:00');
		const [warns, infos] = [w.count('WARN'), w.count('INFO')];
		w.hourly = ok(file(w.now));
		w.watch.check();
		assert.equal(w.count('WARN'), warns);
		assert.equal(w.count('INFO'), infos + 1);
		assert.match(w.logs.at(-1)[1], /戻りました.*最新/);
		assert.deepEqual(w.watch.state().items.map((i) => i.kind), ['weekly']);
	});

	test('古かった毎週がフォルダごと消えても、「戻った」としない', () => {
		const w = setup();
		w.rest = { weekly: ok(file(at('2026/12/10 00:02'))) };
		w.runTo('2026/12/27 14:00');
		w.rest = { weekly: MISSING };
		w.runTo('2026/12/27 14:30');
		assert.deepEqual(w.watch.state().items.map((i) => i.kind), ['weekly']);
	});

	// 毎月だと、次の控えができるまで 1 か月「読めません」が残る
	test('読めなかった区分が読めるようになれば、中が空でも「読めない」を消す', () => {
		const w = setup();
		const fresh = () => ok(file(w.now));
		w.rest = { monthly: UNREADABLE };
		for (const hour of [13, 14, 15]) {
			w.runTo(`2026/12/27 ${hour}:00`);
			w.hourly = fresh();
		}
		assert.deepEqual(w.watch.state().items.map((i) => i.kind), ['monthly']);
		w.rest = { monthly: MISSING };
		w.runTo('2026/12/27 15:10');
		assert.deepEqual(w.watch.state().items, []);
	});

	test('読めない区分を、始めのログで「1 本も無い」と書かない', () => {
		const lines = [];
		const now = at('2026/12/27 12:00');
		createBackupWatch({
			now: () => now, readBackups: () => readings(ok(file(now)), now, { monthly: UNREADABLE }),
			wasPostedToday: () => false, post() {}, onChange() {},
			log: { info: (text) => lines.push(text), warn() {}, error() {} },
		}).check();
		assert.deepEqual(lines.filter((text) => /1 本も無い/.test(text)), []);
	});

	test('数えなかった控えは、1 日 1 行だけログに書く', () => {
		const w = setup();
		w.hourly = ok(file(at('2026/12/27 12:00')), file(at('2026/12/27 12:30'), 0));
		w.runTo('2026/12/27 14:00');
		assert.equal(w.logs.filter(([, text]) => /数えません/.test(text)).length, 1);
	});

	test('1 本も無い区分は、始めたときに 1 行だけ書く', () => {
		const lines = [];
		const now = at('2026/12/27 12:00');
		const watch = createBackupWatch({
			now: () => now, readBackups: () => readings(ok(file(now)), now, { monthly: MISSING }),
			wasPostedToday: () => false, post() {}, onChange() {},
			log: { info: (text) => lines.push(text), warn() {}, error() {} },
		});
		watch.check();
		watch.check();
		assert.equal(lines.filter((text) => /1 本も無い.*毎月/.test(text)).length, 1);
	});

	test('1 本も無いときは、dialog と public にも出す', () => {
		const w = setup();
		w.hourly = ok();
		w.rest = NO_REST;
		w.runTo('2026/12/27 14:00');
		assert.equal(w.watch.state().alert, true);
		w.watch.noteShown();
		assert.match(w.posted[0], /1 本もありません/);
	});
});

describe('失敗しても落とさない', () => {
	test('一覧が例外を投げても続き、同じ失敗のログは 1 日 1 行', () => {
		const w = setup();
		w.readFails = new Error('読めません');
		w.runTo('2026/12/27 14:00');
		assert.equal(w.count('ERROR'), 1);
		w.readFails = null;
		w.runTo('2026/12/27 17:00');
		assert.equal(w.watch.state().items.length, 1);
	});

	test('投稿に失敗したら、出したことにせず、次の回で出す', () => {
		const w = setup();
		w.runTo('2026/12/27 16:00');
		w.postFails = new Error('DB が忙しい');
		w.watch.noteShown();
		w.runTo('2026/12/27 16:10');
		assert.equal(w.posted.length, 0);
		w.postFails = null;
		w.runTo('2026/12/27 16:15');
		assert.equal(w.posted.length, 1);
	});

	// 画面はもう「届いた」と覚えているので、ここで忘れるとその日の分が抜ける
	test('知らせが来た回に一覧を読めなくても、次の回で出す', () => {
		const w = setup();
		w.runTo('2026/12/27 16:00');
		w.readFails = new Error('読めません');
		w.watch.noteShown();
		assert.equal(w.posted.length, 0);
		w.readFails = null;
		w.runTo('2026/12/27 16:05');
		assert.equal(w.posted.length, 1);
	});

	test('出したかを確かめられないときは、出さずに次の回で確かめる', () => {
		const w = setup();
		w.runTo('2026/12/27 16:00');
		w.askFails = new Error('DB が忙しい');
		w.watch.noteShown();
		assert.equal(w.posted.length, 0);
		w.askFails = null;
		w.runTo('2026/12/27 16:05');
		assert.equal(w.posted.length, 1);
	});

	test('画面へ配るところで例外が出ても、見張りは続く', () => {
		const w = setup({ onChange: () => { throw new Error('切れた相手'); } });
		w.runTo('2026/12/27 17:00');
		assert.equal(w.watch.state().items.length, 1);
	});
});

describe('_backup/ を読む', () => {
	let root;
	before(() => {
		const tmp = join(dirname(fileURLToPath(import.meta.url)), '..', 'tmp');
		mkdirSync(tmp, { recursive: true });
		root = mkdtempSync(join(tmp, 'backup-watch-'));
		mkdirSync(join(root, 'hourly'));
		mkdirSync(join(root, 'daily'));
		mkdirSync(join(root, 'special'));
		writeFileSync(join(root, 'hourly', 'chat-20261227-112200.db.zip'), 'x');
		writeFileSync(join(root, 'hourly', 'note.txt'), 'x');
		// 直下の節目の控えと special/ は数えない
		writeFileSync(join(root, 'chat-20261227-160000.db'), 'x');
		writeFileSync(join(root, 'special', 'chat-20261227-160000.db.zip'), 'x');
		// monthly はフォルダでなくファイル。「無い」と混ぜない
		writeFileSync(join(root, 'monthly'), 'x');
	});
	after(() => rmSync(root, { recursive: true, force: true }));

	test('区分ごとに読み、「無い」と「読めない」を分ける', () => {
		const read = readBackups(root);
		assert.deepEqual(read.hourly, { status: 'ok', files: [{ name: 'chat-20261227-112200.db.zip', size: 1 }] });
		assert.deepEqual(read.daily, { status: 'ok', files: [] });
		assert.equal(read.weekly.status, 'missing');
		assert.equal(read.monthly.status, 'unreadable');
	});

	// 名前が 11:22 で、更新日時が 21:17 の控えが実際にある
	test('更新日時でなく、名前の日時を採る', () => {
		const now = at('2026/12/27 21:17');
		utimesSync(join(root, 'hourly', 'chat-20261227-112200.db.zip'), now / 1000, now / 1000);
		const judged = judgeBackup({ readings: readBackups(root), now, awakeMs: DAY });
		assert.equal(judged.hourly.newest, at('2026/12/27 11:22'));
		assert.equal(judged.latest.newest, at('2026/12/27 11:22'));
		assert.equal(judged.latest.verdict, 'stale');
	});

	test('置き場ごと無ければ、全部「無い」', () => {
		const read = readBackups(join(root, 'nothing'));
		assert.deepEqual(Object.values(read).map((r) => r.status), ['missing', 'missing', 'missing', 'missing']);
	});
});

describe('見張る条件', () => {
	const root = dirname(dirname(fileURLToPath(import.meta.url)));

	test('サービスとして、本番の置き場で動いているときだけ見張る', () => {
		assert.equal(whyNotWatching({ managed: 'winsw', dataDir: join(root, '_data'), root }), '');
		assert.match(whyNotWatching({ managed: undefined, dataDir: join(root, '_data'), root }), /サービス/);
		assert.match(whyNotWatching({ managed: 'winsw', dataDir: join(root, 'tmp', '_data'), root }), /置き場/);
		assert.match(whyNotWatching({ managed: 'winsw', dataDir: join(root, '_data', 'inner'), root }), /置き場/);
	});

	test('本番の置き場を / 区切り・小文字で渡しても見張る', { skip: process.platform !== 'win32' }, () => {
		const dataDir = join(root, '_data').replaceAll('\\', '/').toLowerCase();
		assert.equal(whyNotWatching({ managed: 'winsw', dataDir, root }), '');
	});
});

// 改行と記号を含む長い文なので、形をそのまま持っておく
test('public の文面は、誰が対応するかを名乗る', () => {
	assert.equal(
		publicBody({ reason: 'old', newest: at('2026/12/27 14:00') }, at('2026/12/28 17:30')),
		'【控えの警告】本番の DB の控えが、12/27 14:00 を最後に増えていません (27 時間)。\n' +
		'対応するのは ai-chat-lite のセッションです。利用者に伝え、控えのタスク (タスクスケジューラの \\ai-chat-lite\\) と logs/ の控えのログを確かめてください。PC からログオフしている間は、控えは取れません。\n' +
		'ほかのプロジェクトは、対応も返信も要りません。控えが戻るまで、1 日 1 回お知らせします。'
	);
});

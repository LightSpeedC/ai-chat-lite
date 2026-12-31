import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { KINDS } from './backup.mjs';
import { comparePlaces } from './place.mjs';

/**
 * 本番の DB の控えが増えなくなったら知らせる (i261227-02)。
 *
 * 控えはタスクスケジューラが取る。タスクが消えたり、パスワードが合わなくなったりすると
 * 黙って止まるので、控えの仕組みとは別に、サーバが _backup/ のファイル名を見る。
 *
 * ここは読むだけで、控えを消さず、作らない。DB も直接は触らない (投稿は渡された関数で行う)。
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const JST_OFFSET_MS = 9 * HOUR;

/** 見る間隔 */
export const CHECK_MS = 5 * MIN;

/** 前の回からこれより空いたら、休止していたとみなして、動いている時間を数え直す */
const SLEEP_GAP_MS = 10 * MIN;

/** これより先の日時の名前は数えない。時計のわずかなずれは許す */
const FUTURE_MS = 10 * MIN;

/**
 * 「古い」とする前に、サーバが続けて動いているべき時間。
 *
 * 次の正時まで最大 60 分、取り戻しの遅れ 10 分、メンテナンスの印を待つ最大 5 分に、
 * 余裕を足した。朝に PC を起動した直後に騒がないためにある。
 */
const AWAKE_MS = 90 * MIN;
/** 24 時間より古いときは、これだけ動いていれば判定する */
const AWAKE_LONG_MS = 30 * MIN;
const LONG_MS = DAY;

/**
 * 4 つの区分の全部で一番新しい控え (86-B)。dialog と public に出すのはこれだけ。
 *
 * 毎時だけが止まると、毎日 00:01 の控えで警告がいったん消え、3 時間を過ぎるとまた出る。
 */
const LATEST = 'latest';
const LATEST_LIMIT = 3 * HOUR; // 79-A

/** 区分ごとの「古い」とするまでの時間 (81-A)。毎時は「最新」で見るので、読めないときだけ知らせる */
const LIMITS = { hourly: Infinity, daily: 3 * DAY, weekly: 10 * DAY, monthly: 35 * DAY };

const labelOf = (kind) => (kind === LATEST ? '最新' : KINDS[kind].label);

/** focus が来ない日に public へ出す時刻 (JST の時) */
const EVENING_HOUR = 18;

/** public の文面の頭。その日に出したかを、これで引く */
export const ALERT_MARK = '【控えの警告】';

/** ミリ秒を、JST の値を UTC の位置に置いた Date にする (time.mjs と同じ考え方) */
const jst = (ms) => new Date(ms + JST_OFFSET_MS);
const two = (n) => String(n).padStart(2, '0');

/** 2026/12/27 */
const dateOf = (ms) => jst(ms).toISOString().slice(0, 10).replaceAll('-', '/');

/** 12/27 14:00 */
const shortTime = (ms) => {
	const d = jst(ms);
	return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
};

/** 5 時間 ／ 3 日 */
const howLong = (ms) => (ms < 3 * DAY ? `${Math.floor(ms / HOUR)} 時間` : `${Math.floor(ms / DAY)} 日`);

/**
 * 控えの名前から、取った日時をミリ秒で返す。控えでない名前と、実在しない日時は null。
 *
 * 更新日時は使わない。コピーや展開で変わる (backup.mjs の listBackups と同じ)。
 */
export function parseBackupTime(name) {
	const m = /^chat-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.db(?:\.zip)?$/.exec(name);
	if (!m) return null;
	const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
	const utc = Date.UTC(year, month - 1, day, hour, minute, second);
	// 13 月や 2/30 は、Date が次の月へ繰り上げる。戻して違えば実在しない
	const back = new Date(utc).toISOString().replace(/\D/g, '').slice(0, 14);
	return back === m.slice(1).join('') ? utc - JST_OFFSET_MS : null;
}

/**
 * _backup/ の区分ごとに、控えの名前と大きさを読む。
 *
 * backup.mjs の listAllBackups は、読めないのと無いのを分けず、1 つ読めないと全部が
 * 止まる。控えのタスクも使う部品なので変えず、ここで読む。
 *
 * @param {string} backupRoot _backup のパス
 * @returns {Record<string, { status: 'ok' | 'missing' | 'unreadable', files: { name: string, size: number }[] }>}
 */
export function readBackups(backupRoot) {
	const readings = {};
	for (const kind of Object.keys(LIMITS)) {
		const dir = join(backupRoot, kind);
		try {
			const files = [];
			for (const name of readdirSync(dir)) {
				if (parseBackupTime(name) === null) continue;
				// 一覧のあとに世代整理で消えることがある
				const stat = statSync(join(dir, name), { throwIfNoEntry: false });
				if (stat) files.push({ name, size: stat.size });
			}
			readings[kind] = { status: 'ok', files };
		} catch (err) {
			readings[kind] = { status: err?.code === 'ENOENT' ? 'missing' : 'unreadable', files: [] };
		}
	}
	return readings;
}

/**
 * 「最新」と区分ごとに、新しい・古い・まだ判定しない、を決める。ファイルも DB も触らない。
 *
 * 「まだ判定しない」を「新しい」と分けるのは、休止から戻って数え直す間に、
 * 出ている警告を消して「戻った」と書かないため。
 *
 * @param {{ readings: ReturnType<typeof readBackups>, now: number, awakeMs: number }} input
 * @returns {Record<string, { verdict: 'fresh' | 'stale' | 'pending', reason: '' | 'old' | 'none' | 'unreadable',
 *                            newest: number | null, ignored: string[] }>}
 */
export function judgeBackup({ readings, now, awakeMs }) {
	const judged = { [LATEST]: null }; // 画面とログで先に並べる
	for (const [kind, limit] of Object.entries(LIMITS)) {
		const { status, files } = readings[kind];
		const ignored = [];
		let newest = null;
		for (const { name, size } of files) {
			const time = parseBackupTime(name);
			if (time === null || size === 0 || time > now + FUTURE_MS) {
				ignored.push(name);
			} else if (newest === null || time > newest) {
				newest = time;
			}
		}

		// 毎月の 1 本目ができるまで最長 1 か月かかる。区分が空なだけでは騒がない
		const reason = status === 'unreadable' ? 'unreadable' : newest !== null && now - newest > limit ? 'old' : '';
		const verdict = reason === '' ? 'fresh' : awakeMs >= AWAKE_MS ? 'stale' : 'pending';
		judged[kind] = { verdict, reason, newest, ignored };
	}
	judged[LATEST] = judgeLatest(judged, now, awakeMs);
	return judged;
}

/** 全部の区分で一番新しい控えを見る (86-B) */
function judgeLatest(judged, now, awakeMs) {
	const times = Object.keys(LIMITS).map((kind) => judged[kind].newest).filter((time) => time !== null);
	const newest = times.length > 0 ? Math.max(...times) : null;
	const reason = newest === null ? 'none' : now - newest > LATEST_LIMIT ? 'old' : '';
	const base = { reason, newest, ignored: [] };
	if (reason === '') return { ...base, verdict: 'fresh' };
	// 読めない毎時に新しい控えがあるかもしれない。毎時の「読めない」として知らせる
	if (judged.hourly.reason === 'unreadable') return { ...base, verdict: 'pending' };
	const needMs = newest !== null && now - newest > LONG_MS ? AWAKE_LONG_MS : AWAKE_MS;
	return { ...base, verdict: awakeMs >= needMs ? 'stale' : 'pending' };
}

/** 見張らない理由。見張るなら空 */
export function whyNotWatching({ managed, dataDir, root }) {
	if (managed !== 'winsw') return 'サービスとして動いていないため';
	const relation = comparePlaces(dataDir, join(root, '_data'));
	return relation === 'same' ? '' : `置き場が本番の _data ではないため (${relation})`;
}

/** public に出す文面 */
export function publicBody({ reason, newest }, now) {
	const what = reason === 'none'
		? '本番の DB の控えが、1 本もありません。'
		: `本番の DB の控えが、${shortTime(newest)} を最後に増えていません (${howLong(now - newest)})。`;
	return [
		`${ALERT_MARK}${what}`,
		'対応するのは ai-chat-lite のセッションです。利用者に伝え、控えのタスク (タスクスケジューラの \\ai-chat-lite\\) と logs/ の控えのログを確かめてください。PC からログオフしている間は、控えは取れません。',
		'ほかのプロジェクトは、対応も返信も要りません。控えが戻るまで、1 日 1 回お知らせします。',
	].join('\n');
}

/** ログに書く 1 件分 */
function describeItem({ label, reason, newest }, now) {
	if (reason === 'unreadable') return `${label}: 置き場を読めません`;
	if (reason === 'none') return `${label}: 1 本もありません`;
	return `${label}: ${shortTime(newest)} から増えていません (${howLong(now - newest)})`;
}

/**
 * 見張りを作る。
 *
 * 中の失敗は全部受け止めてログに書く。タイマーから呼ばれるので、投げるとサーバが落ちる。
 *
 * @param {object} deps
 * @param {() => ReturnType<typeof readBackups>} deps.readBackups
 * @param {() => boolean} deps.wasPostedToday 今日の分がもう public にあるか
 * @param {(body: string) => void} deps.post public へ出す
 * @param {(state: object) => void} deps.onChange 画面へ配る
 * @param {{ info: Function, warn: Function, error: Function }} deps.log
 * @param {() => number} [deps.now]
 */
export function createBackupWatch({ readBackups: read, wasPostedToday, post, onChange, log, now = Date.now }) {
	let awakeSince = null;  // 続けて動き始めた時刻
	let lastCheck = null;
	let stale = {};         // 区分 → { reason, newest }。古いものだけ
	let latestJudged = false; // 直近の回で、「最新」を「古い」と判定できたか (前の状態を保っただけなら false)
	let seenLatest = null; // これまでに見た、一番新しい控えの日時
	const troubleSince = {}; // 区分 → 「読めない・無い」が始まった時刻
	let state = { date: dateOf(now()), alert: false, items: [] };
	let postedDate = '';    // public にあると分かっている日付
	let wantedDate = '';    // dialog が出て、public に出すと決めた日付
	const written = new Map(); // 1 日 1 行だけ書くもの → 最後に書いた日付
	let timer = null;

	/** 同じ種類の行は、1 日 1 回だけ書く */
	function writeDaily(what, write) {
		const today = dateOf(now());
		if (written.get(what) === today) return;
		written.set(what, today);
		write();
	}

	/** 失敗を受け止める */
	function guard(what, fn) {
		try {
			return { ok: true, value: fn() };
		} catch (err) {
			writeDaily(what, () => log.error(`控えの見張り: ${what}に失敗しました: ${err?.message ?? err}`));
			return { ok: false };
		}
	}

	/**
	 * 「読めない・無い」は、それが 90 分続くまで判定しない。
	 * ウイルス対策が掴んだだけの 1 回で、帯や public に出さないため。前に見た控えが見えず、
	 * 「最新」がそれより古い控えへ戻った回も同じに扱う。
	 */
	function settle(kind, { verdict, reason, newest }, at) {
		const wentBack = kind === LATEST && newest !== null && newest < seenLatest;
		if (reason !== 'unreadable' && reason !== 'none' && !wentBack) {
			delete troubleSince[kind];
			return verdict;
		}
		troubleSince[kind] ??= at;
		if (verdict === 'fresh') return verdict;
		return at - troubleSince[kind] < AWAKE_MS ? 'pending' : verdict;
	}

	function look() {
		const at = now();
		const first = lastCheck === null;
		// 時計が戻ったときも数え直す
		if (first || at - lastCheck > SLEEP_GAP_MS || at < lastCheck) awakeSince = at;
		lastCheck = at;
		latestJudged = false;

		const judged = judgeBackup({ readings: read(), now: at, awakeMs: at - awakeSince });
		const next = {};
		if (judged[LATEST].newest > seenLatest) seenLatest = judged[LATEST].newest;
		for (const [kind, one] of Object.entries(judged)) {
			const verdict = settle(kind, one, at);
			if (verdict === 'stale') next[kind] = { reason: one.reason, newest: one.newest };
			// 判定できない間と、古かった区分が空になったときは、前のまま。「戻った」のは新しい控えを見たときだけ
			else if (stale[kind] && (verdict === 'pending' || (one.newest === null && stale[kind].reason === 'old'))) next[kind] = stale[kind];
			if (kind === LATEST) latestJudged = verdict === 'stale';
		}
		describeOdd(judged, first);
		report(next, at);
	}

	/** 判定に出ないが、あとから調べるときに要ることを書く */
	function describeOdd(judged, first) {
		const ignored = Object.entries(judged).flatMap(([kind, { ignored: names }]) => names.map((name) => `${kind}/${name}`));
		if (ignored.length > 0) {
			writeDaily('数えない控え', () => log.info(`控えの見張り: 大きさが 0 か、日時が先の控えは数えません: ${ignored.join('・')}`));
		}
		const empty = Object.keys(judged).filter((kind) => kind !== LATEST && judged[kind].newest === null && judged[kind].reason !== 'unreadable');
		if (first && empty.length > 0) {
			log.info(`控えの見張り: まだ 1 本も無い区分: ${empty.map(labelOf).join('・')}`);
		}
	}

	/** ログに書き、変わっていれば画面へ配る */
	function report(next, at) {
		const gone = Object.keys(stale).filter((kind) => !next[kind]);
		const added = Object.keys(next).filter((kind) => stale[kind]?.reason !== next[kind].reason);
		// 読めるようになっただけで、控えが増えたとは限らない
		const readable = gone.filter((kind) => stale[kind].reason === 'unreadable');
		const back = gone.filter((kind) => stale[kind].reason !== 'unreadable');
		stale = next;

		const items = Object.entries(stale).map(([kind, one]) => ({ kind, label: labelOf(kind), ...one }));
		const before = JSON.stringify(state);
		const newDay = state.date !== dateOf(at);
		state = { date: dateOf(at), alert: Boolean(stale[LATEST]), items };

		if (back.length > 0) log.info(`控えが戻りました: ${back.map(labelOf).join('・')}`);
		if (readable.length > 0) log.info(`控えの置き場を読めるようになりました: ${readable.map(labelOf).join('・')}`);
		if (added.length > 0 || (newDay && items.length > 0)) {
			log.warn(`控えが古くなっています。${items.map((i) => describeItem(i, at)).join(' / ')}`);
		}
		if (JSON.stringify(state) !== before) guard('画面への知らせ', () => onChange(state));
	}

	/** 条件がそろっていれば public へ出す。出せなければ、次の回でもう一度試す */
	function postIfDue() {
		// 休止から戻った直後は、10 分ほどで控えが取れる。判定できるまで待つ
		if (!state.alert || !latestJudged) return;
		const at = now();
		const today = dateOf(at);
		if (postedDate === today) return;

		const latest = stale[LATEST];
		const long = latest.reason === 'none' || at - latest.newest > LONG_MS;
		const evening = jst(at).getUTCHours() >= EVENING_HOUR;
		if (wantedDate !== today && !(evening && long)) return;

		const asked = guard('public の確認', wasPostedToday);
		if (!asked.ok) return;
		if (!asked.value && !guard('public への投稿', () => post(publicBody(latest, at))).ok) return;
		postedDate = today;
	}

	function check() {
		if (guard('控えの確認', look).ok) guard('public の判定', postIfDue);
	}

	return {
		check,
		/** いま画面に出すべき中身 */
		state: () => state,
		/** 画面が dialog を出した。見直してから、その日の分がまだなら public へ出す */
		noteShown() {
			const looked = guard('控えの確認', look).ok;
			if (!state.alert) return;
			// 画面は「届いた」と覚える。いま出せなくても、次の回で出せるように覚えておく
			wantedDate = dateOf(now());
			if (looked) guard('public の判定', postIfDue);
		},
		start() {
			if (timer) return;
			check();
			timer = setInterval(check, CHECK_MS);
			timer.unref?.();
		},
		stop() {
			clearInterval(timer);
			timer = null;
		},
	};
}

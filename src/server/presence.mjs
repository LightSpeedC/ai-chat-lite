import { ONLINE_GRACE_MS, WORKING_MS } from './config.mjs';
import { jstBefore } from './time.mjs';
import { listConnectors, getConnector } from './store.mjs';

/**
 * 在席の状態は三段階。
 *
 *   online   long-poll / SSE の接続を保持中               確実にいる
 *   grace    接続は切れたが、最後のアクセスから 90 秒以内か、
 *            作業中 (下の activity)                       まだいるとみなす
 *   offline  それ以降                                     いない
 *
 * 接続の有無を第一の根拠にするのは、long-poll と SSE がどちらも接続を張りっぱなしに
 * するため。サーバー側で接続数を数えるだけで確実な判定ができ、別途ハートビートを
 * 実装せずに済む。
 *
 * grace を挟むのは、AI セッションが待受けを張り直す間に一瞬途切れるため。
 * サブエージェントが終了してから親が次の待受けを立てるまでの空白が、そのまま
 * オフライン表示になるのを防ぐ。
 *
 * 状態を増やすときは、ここではなく ACTIVITY に足す。古い CLI は知らない status を
 * 正しく表示できない (node 版は印が undefined になる)ため、status の値は増やさない。
 */
export const STATUS = {
	ONLINE: 'online',
	GRACE: 'grace',
	OFFLINE: 'offline',
};

/** 画面や CLI にそのまま出せる日本語。色は持たせない \(表示側の責務\) */
export const STATUS_LABEL = {
	[STATUS.ONLINE]: '接続中',
	[STATUS.GRACE]: '一時切断',
	[STATUS.OFFLINE]: 'オフライン',
};

/**
 * いま何をしているか (i261227-07)。status より細かく、画面の色はこちらで決める。
 *
 *   waiting  接続を保持中 (待受けを張っている・画面を開いている)
 *   working  接続は無いが、発言を受け取るか、自分が発言してから 10 分以内
 *   lost     作業中ではなく、切れてから 90 秒以内
 *   offline  どれでもない
 */
export const ACTIVITY = {
	WAITING: 'waiting',
	WORKING: 'working',
	LOST: 'lost',
	OFFLINE: 'offline',
};

/** activity ごとの status と、CLI に出る語。語は、作業中のほかは前から変えない */
const OF_ACTIVITY = {
	[ACTIVITY.WAITING]: { status: STATUS.ONLINE, label: STATUS_LABEL[STATUS.ONLINE] },
	[ACTIVITY.WORKING]: { status: STATUS.GRACE, label: '作業中' },
	[ACTIVITY.LOST]: { status: STATUS.GRACE, label: STATUS_LABEL[STATUS.GRACE] },
	[ACTIVITY.OFFLINE]: { status: STATUS.OFFLINE, label: STATUS_LABEL[STATUS.OFFLINE] },
};

/*
 * 作業中の印。ID → 発言を受け取った、または発言した時刻 (ミリ秒)。
 *
 * 待受けは発言を 1 回受け取ると終わるので、AI が対応している間は接続が無い。
 * 接続だけで判定すると、動いている AI を 90 秒でオフラインと数えてしまう。
 *
 * メモリにだけ持つ。起動し直すと消えるが、10 分で要らなくなる値であり、消えた分の
 * 誤った記録は sweepOffline が抑える。期限を過ぎた印は sweepOffline が片付ける。
 */
const workingSince = new Map();

/** 起動してから一度でも繋いだ ID (待受け・画面・参加・発言) */
const connectedIds = new Set();

/** 作業中の印を付ける。すでにあれば時刻を新しくする */
export function markWorking(connectorId, now = Date.now()) {
	workingSince.set(connectorId, now);
}

/** 作業中の印を消す */
export function clearWorking(connectorId) {
	workingSince.delete(connectorId);
}

/** 期限を過ぎたものも含めて、印があるか */
export function hasWorkingMark(connectorId) {
	return workingSince.has(connectorId);
}

/** 作業中か。印があり、期限の内である */
export function isWorking(connectorId, { now = Date.now(), workingMs = WORKING_MS } = {}) {
	const since = workingSince.get(connectorId);
	return since !== undefined && now - since <= workingMs;
}

/** 起動してから一度でも繋いだことを覚える */
export function noteConnected(connectorId) {
	connectedIds.add(connectorId);
}

/** 起動してから一度でも繋いだか */
export function hasConnected(connectorId) {
	return connectedIds.has(connectorId);
}

/**
 * ID の付け替えに合わせて、メモリの覚えも移す。
 * 2 つの ID をまとめるときは、新しい時刻を残す。
 */
export function renamePresence(fromId, toId) {
	const since = workingSince.get(fromId);
	if (since !== undefined) {
		workingSince.set(toId, Math.max(since, workingSince.get(toId) ?? since));
		workingSince.delete(fromId);
	}
	if (connectedIds.delete(fromId)) connectedIds.add(toId);
}

/** 一覧の並び順。オンラインに近いものを先に置く */
const STATUS_ORDER = {
	[STATUS.ONLINE]: 0,
	[STATUS.GRACE]: 1,
	[STATUS.OFFLINE]: 2,
};

/** 猶予の境界を、DB に入っているのと同じ書式の JST 文字列で返す */
export function graceThreshold(now = Date.now()) {
	return jstBefore(ONLINE_GRACE_MS, now);
}

/**
 * いま何をしているかを返す。
 * @param connector connectors テーブルの 1 行
 * @param threshold graceThreshold() の結果
 * @param {{ now?: number, workingMs?: number }} [when] 判定の時刻と、作業中とみなす長さ
 * @returns {'waiting'|'working'|'lost'|'offline'}
 */
export function getActivity(connector, threshold = graceThreshold(), when = {}) {
	if (!connector) return ACTIVITY.OFFLINE;
	if (connector.active_connection_count > 0) return ACTIVITY.WAITING;
	if (isWorking(connector.connector_id, when)) return ACTIVITY.WORKING;
	// 固定長の JST 文字列同士なので、辞書順の比較がそのまま時刻の前後になる
	return connector.last_active_at >= threshold ? ACTIVITY.LOST : ACTIVITY.OFFLINE;
}

/**
 * 在席の状態を返す。
 * @param connector connectors テーブルの 1 行
 * @param threshold graceThreshold() の結果。一覧を回すときは 1 回だけ求めて渡す
 * @returns {'online'|'grace'|'offline'}
 */
export function getStatus(connector, threshold = graceThreshold()) {
	return OF_ACTIVITY[getActivity(connector, threshold)].status;
}

/**
 * 表示用に 1 人分をまとめる。
 *
 * status が本体で、online と connected はそこから導ける値。
 * 「いるかどうか」だけを見たい場面と「本当に繋がっているか」を見たい場面が
 * どちらもあるため、判定を呼び出し側で書き直さずに済むよう併せて返す。
 */
export function describeConnector(connector, threshold = graceThreshold(), when = {}) {
	const activity = getActivity(connector, threshold, when);
	const { status, label } = OF_ACTIVITY[activity];
	return {
		connector_id: connector.connector_id,
		connector_role: connector.connector_role,
		status,
		status_label: label,
		activity,
		online: status !== STATUS.OFFLINE,
		connected: status === STATUS.ONLINE,
		active_connection_count: connector.active_connection_count,
		first_joined_at: connector.first_joined_at,
		last_active_at: connector.last_active_at,
	};
}

/**
 * 参加者一覧。online → grace → offline の順に、その中では最後のアクセスが
 * 新しい順で並べる。画面の一覧をそのまま描ける形にしておく。
 * @param {{ now?: number, workingMs?: number }} [when]
 */
export function listPresence(when = {}) {
	const threshold = graceThreshold(when.now);
	return listConnectors()
		.map((u) => describeConnector(u, threshold, when))
		.sort((a, b) => {
			const diff = STATUS_ORDER[a.status] - STATUS_ORDER[b.status];
			if (diff !== 0) return diff;
			return a.last_active_at < b.last_active_at ? 1 : -1;
		});
}

/** 1 人分の状態。居なければ null */
export function getPresence(connectorId, when = {}) {
	const found = getConnector(connectorId);
	return found ? describeConnector(found, graceThreshold(when.now), when) : null;
}

/** 状態ごとの人数。「3 人が接続中」のような表示に使う */
export function countByStatus() {
	const threshold = graceThreshold();
	const counts = { [STATUS.ONLINE]: 0, [STATUS.GRACE]: 0, [STATUS.OFFLINE]: 0 };
	for (const c of listConnectors()) counts[getStatus(c, threshold)]++;
	return counts;
}

/** オフラインでない人数 \(online と grace の合計\) */
export function countOnline() {
	const counts = countByStatus();
	return counts[STATUS.ONLINE] + counts[STATUS.GRACE];
}

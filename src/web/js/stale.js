/*
 * 参加・離脱を画面から外す判定。
 *
 * chat.js から切り離してあるのは、テストから読めるようにするため。chat.js は
 * 読み込んだ時点で document を触るので、node からは読めない (markdown.js と同じ理由)。
 */

/** 画面に出さない種類。参加・離脱・オフライン・戻りは、どれもこの 2 つのどちらかになる */
const HIDDEN_KINDS = ['join', 'leave'];

/** かつて、参加・離脱の行を画面に出しておいた長さ。今は新しさによらず出さない */
export const SYSTEM_KEEP_MS = 12 * 3600 * 1000;

/** JST は UTC より 9 時間進んでいる。日本標準時に夏時間は無いので常に固定 */
const JST_OFFSET_MS = 9 * 3600 * 1000;

/**
 * 指定ミリ秒前の JST を、サーバーと同じ書式 (yyyy/mm/dd hh:mm:ss.mmm)で返す。
 *
 * 文字列のまま比べられるので、Date のパース (ブラウザのタイムゾーン依存)を挟まない。
 * 固定長で辞書順と時系列順が一致するため、比較演算子がそのまま使える。
 * サーバー側の time.mjs と同じ形を作っている。
 */
export function jstBefore(ms, now = Date.now()) {
	return new Date(now + JST_OFFSET_MS - ms)
		.toISOString()
		.slice(0, 23)
		.replace('T', ' ')
		.replaceAll('-', '/');
}

/**
 * 画面に出さない、参加・離脱の行かどうか。
 *
 * 以前は 12 時間より古いものだけを外していた。在席は印の色で分かるようにしたので、
 * 新しいものも出さない (i261227-07 の決定 70-A)。行そのものは残り、recent などで読める。
 *
 * 対象は join と leave だけである。archive (片付けの知らせ)と notice (案内)は
 * 残す。片付けの知らせには戻すボタンが付いているため、消すと戻せなくなる。
 * 発言 (say)はもちろん残す。
 */
export function isStaleSystem(m) {
	return HIDDEN_KINDS.includes(m.msg_kind);
}

/**
 * 履歴を取る道。隠す種類を、取るときに除く。
 *
 * 取ってから隠すだけだと、直近の 50 件が出入りの行ばかりのときに何も出ない。
 * 古いサーバーは exclude を無視して全部を返すので、描くときの isStaleSystem も要る。
 *
 * @param {string} room
 * @param {{ limit: number, before?: number | null }} options before より古いものを取る
 */
export function historyPath(room, { limit, before = null }) {
	const params = new URLSearchParams({ room_id: room, limit: String(limit), exclude: HIDDEN_KINDS.join(',') });
	if (before !== null) params.set('before', String(before));
	return `/api/history?${params}`;
}

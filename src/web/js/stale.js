/*
 * 参加・離脱を画面から外す判定。
 *
 * chat.js から切り離してあるのは、テストから読めるようにするため。chat.js は
 * 読み込んだ時点で document を触るので、node からは読めない (markdown.js と同じ理由)。
 */

/** 画面に出さない種類。参加・離脱・オフライン・戻りは、どれもこの 2 つのどちらかになる */
const HIDDEN_KINDS = ['join', 'leave'];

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

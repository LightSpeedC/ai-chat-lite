/*
 * 在席の印を、何色で出すかを決める (i261227-07)。
 *
 * chat.js から切り離してあるのは、テストから読めるようにするため (stale.js と同じ理由)。
 */

/** 状態の語。色だけに頼らないよう、一覧と印の説明に出す。鍵は .mark の class と同じ */
export const ACTIVITY_LABEL = {
	waiting: '待受け中',
	working: '作業中',
	lost: '一時切断',
	offline: 'オフライン',
};

/** activity が無いとき・知らない値のときに、status から決める */
const FROM_STATUS = { online: 'waiting', grace: 'lost', offline: 'offline' };

/**
 * 参加者 1 人の状態を返す。必ず ACTIVITY_LABEL の鍵のどれかになる。
 *
 * 画面のファイルは要求のたびに読まれるので、サーバーを入れ替える途中では、新しい画面が
 * activity を返さない古いサーバーに繋がることがある。そのときは status で決める。
 */
export function activityOf(connector) {
	const { activity, status } = connector ?? {};
	if (Object.hasOwn(ACTIVITY_LABEL, activity ?? '')) return activity;
	return Object.hasOwn(FROM_STATUS, status ?? '') ? FROM_STATUS[status] : 'offline';
}

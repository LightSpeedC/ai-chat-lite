/*
 * 控えが古いときの、帯と dialog (i261227-02、決定 80-D・81-A・86-B)。
 *
 * サーバが SSE の backup で送る状態を受け取り、帯はいつでも出す。dialog は、画面に
 * focus があるときだけ、その日に 1 回出す。出したらサーバへ知らせ、サーバが public へ
 * 1 日 1 回だけ出す。
 *
 * 状態が一度も来ないとき (新しい画面が古いサーバに繋がったとき・試験のサーバ) は、何もしない。
 */

/** 最後に打ってからこれだけ空くまで、dialog を出さない。打った Enter で閉じるのを防ぐ */
export const INPUT_PAUSE_MS = 3000;

/** 出せないときに、もう一度見るまでの間 */
export const RETRY_MS = 1000;

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const JST_OFFSET_MS = 9 * HOUR;

const two = (n) => String(n).padStart(2, '0');

/** 12/27 14:00。ブラウザの地域に頼らず JST で書く */
function shortTime(ms) {
	const d = new Date(ms + JST_OFFSET_MS);
	return `${two(d.getUTCMonth() + 1)}/${two(d.getUTCDate())} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

function howLong(ms) {
	return ms < 3 * DAY ? `${Math.max(0, Math.floor(ms / HOUR))} 時間` : `${Math.floor(ms / DAY)} 日`;
}

/** 帯と dialog の文面。古いものが無ければ空 */
export function alertText(state, now) {
	if (!state || state.items.length === 0) return '';
	const lines = state.items.map(({ kind, label, reason, newest }) => {
		if (reason === 'unreadable') return `${label}の控えの置き場を読めません。`;
		// latest は、毎時・毎日・毎週・毎月の全部で一番新しい控え (86-B)
		const what = kind === 'latest' ? 'DB の控え' : `${label}の控え`;
		if (reason === 'none') return `${what}が 1 本もありません。`;
		return `${what}が ${shortTime(newest)} から増えていません (${howLong(now - newest)})。`;
	});
	return `${lines.join('')}サーバーの PC の、タスクスケジューラの「ai-chat-lite」を確かめてください。`;
}

/**
 * いつ出すかを決める。要素・時計・送り先は渡してもらう。
 *
 * @param {object} page
 * @param {() => number} page.now
 * @param {() => boolean} page.hasFocus
 * @param {() => boolean} page.isBusy ほかの dialog が開いている・変換中・打った直後
 * @param {(text: string) => void} page.setBand 空なら帯を消す
 * @param {() => void} page.openDialog
 * @param {() => void} page.closeDialog
 * @param {() => boolean} page.isOpen
 * @param {() => Promise<unknown>} page.send サーバへ「出した」と知らせる
 * @param {{ getItem(key: string): string | null, setItem(key: string, value: string): void }} page.storage
 * @param {(fn: () => void) => void} page.later RETRY_MS 後に呼ぶ
 */
export function createBackupAlert({ now, hasFocus, isBusy, setBand, openDialog, closeDialog, isOpen, send, storage, later }) {
	let state = null;
	let bandText = '';        // いま帯に出している文
	let waiting = false;      // もう一度見る予約がある
	let sending = false;
	let closingBySelf = false; // 控えが戻って自動で閉じる途中
	const memory = new Map();  // storage が使えないときの代わり

	/** 日付を覚える。何を (shown・sent・closed) その日にしたか */
	function remember(what, date) {
		memory.set(what, date);
		try {
			storage.setItem(`aichat.backup.${what}`, date);
		} catch {
			// プライベートウィンドウなどで使えないことがある。開いている間だけ覚える
		}
	}
	function did(what, date) {
		if (memory.get(what) === date) return true;
		try {
			return storage.getItem(`aichat.backup.${what}`) === date;
		} catch {
			return false;
		}
	}

	/** 出した日の分を、届くまで知らせる。届かなければ、次の focus か状態の変化で送り直す */
	async function report() {
		const date = state.date;
		if (sending || !did('shown', date) || did('sent', date)) return;
		sending = true;
		try {
			await send();
			remember('sent', date);
		} catch {
			// 切断やメンテナンス。帯は出ているので、画面では騒がない
		} finally {
			sending = false;
		}
	}

	function consider() {
		if (!state?.alert) return;
		if (isOpen()) {
			// 開いたまま日が変わった。見ている人がいれば、新しい日の分も出したことになる
			if (hasFocus()) remember('shown', state.date);
		} else if (!did('closed', state.date) && hasFocus()) {
			if (isBusy()) {
				wait();
				return;
			}
			openDialog();
			remember('shown', state.date);
		}
		report();
	}

	function wait() {
		if (waiting) return;
		waiting = true;
		later(() => {
			waiting = false;
			consider();
		});
	}

	/** 文が変わったときだけ書く。書くたびにログの欄が動き、帯が読み上げられるため */
	function refresh() {
		const text = alertText(state, now());
		if (text === bandText) return;
		bandText = text;
		setBand(text);
	}

	return {
		/** サーバから状態が届いた */
		update(next) {
			state = next;
			refresh();
			if (!state.alert && isOpen()) {
				closingBySelf = true;
				closeDialog();
			}
			consider();
		},
		onFocus: consider,
		/** dialog が閉じた (ボタン・Esc) */
		onClosed() {
			if (closingBySelf) closingBySelf = false;
			else if (state) remember('closed', state.date);
		},
		/** 経過の時間を書き直す */
		refresh,
	};
}

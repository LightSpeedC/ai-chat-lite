import { addMessage } from './store.mjs';
import { listPresence } from './presence.mjs';
import { publish, publishPresence } from './hub.mjs';

/*
 * 在席の変化とシステムメッセージを配る (i261216-01 で server.mjs から切り出した)。
 * lastPresenceJson は状態なので、server.mjs と handlers-archive.mjs が同じものを使う。
 */

/** 直近に配った在席の状態。変化したときだけ SSE へ流す */
let lastPresenceJson = '';

export function broadcastPresence() {
	const list = listPresence();
	const json = JSON.stringify(list);
	if (json === lastPresenceJson) return;
	lastPresenceJson = json;
	publishPresence(list);
}

/*
 * システムメッセージを積んで配る。
 *
 * refArchivedSeq は片付け・戻しの通知だけが持つ。どの操作を指しているかを
 * 本文とは別に残しておくと、画面がその場で戻すボタンを出せる。本文は
 * --description で書き換えられるため、番号を本文から拾うことはできない。
 */
export function postSystemMessage(roomId, connectorId, kind, body, refArchivedSeq = null) {
	const message = addMessage({ roomId, fromConnectorId: connectorId, kind, body, refArchivedSeq });
	publish(message);
	return message;
}

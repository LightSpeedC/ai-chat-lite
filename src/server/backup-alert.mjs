import { join } from 'node:path';

import { DATA_DIR, DEFAULT_ROOM, ROOT } from './config.mjs';
import { log as serverLog } from './log.mjs';
import { jstTodayMidnight } from './time.mjs';
import { getFiltered } from './store.mjs';
import { postSystemMessage } from './broadcast.mjs';
import { publishBackup } from './hub.mjs';
import { ALERT_MARK, createBackupWatch, readBackups, whyNotWatching } from './backup-watch.mjs';
import { SERVER_ID } from './server.mjs';

/**
 * 控えの見張り (backup-watch.mjs) を、DB・画面・public につなぐ (i261227-02)。
 *
 * main.mjs が、通常の応答に切り替えたあとで読み込む。ここが読めなくても、
 * サーバは動き続ける。
 */

/**
 * 今日 (JST) の分が、もう public にあるか。
 *
 * 出したことを別に覚えず、発言そのものを引く。再起動しても残り、記録とずれない。
 * 種類を notice に絞ってから数える。文面を引用した発言が多い日に、件数の上限で漏れないため。
 */
function wasPostedToday() {
	return getFiltered(DEFAULT_ROOM, {
		sinceTs: jstTodayMidnight(),
		find: ALERT_MARK,
		from: SERVER_ID,
		exclude: new Set(['say', 'join', 'leave', 'archive']),
		limit: 1,
	}).length > 0;
}

/**
 * public へ出す。
 *
 * 種類は案内 (notice)。say にすると、同じ ID を名乗るセッションが自分の発言と取り違える。
 * touchConnector は呼ばない。待受けを張っていないときに呼ぶと、90 秒後に
 * 「ai-chat-lite がオフラインになりました」が積まれる。
 */
function post(body) {
	postSystemMessage(DEFAULT_ROOM, SERVER_ID, 'notice', body);
}

/** 見張りを、本物の DB と画面につないで作る。試験は、時計と一覧だけを差し替える */
export function connectBackupWatch(overrides = {}) {
	return createBackupWatch({
		readBackups: () => readBackups(join(ROOT, '_backup')),
		wasPostedToday,
		post,
		onChange: publishBackup,
		log: serverLog,
		...overrides,
	});
}

/**
 * 本番のサービスなら、見張りを始めて返す。そうでなければ、理由をログに書いて null を返す。
 */
export function startBackupWatch({ managed = process.env.AICHAT_MANAGED, dataDir = DATA_DIR, root = ROOT, log = serverLog } = {}) {
	const why = whyNotWatching({ managed, dataDir, root });
	if (why) {
		log.info(`控えの見張り: 見張りません (${why})`);
		return null;
	}
	const watch = connectBackupWatch({ log });
	watch.start();
	log.info('控えの見張り: 始めました');
	return watch;
}

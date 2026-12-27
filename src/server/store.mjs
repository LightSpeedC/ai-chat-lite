import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import { DB_PATH, MAX_HISTORY_LIMIT, DEFAULT_ROOM } from './config.mjs';
import { REQUIRED_TABLES } from './tables.mjs';
import { nowJst } from './time.mjs';
import { makeMsgId, dayOfSentAt, parseMsgId } from './msg-id.mjs';
import { log } from './log.mjs';

mkdirSync(dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);

// WAL は読み手と書き手が同時に動けるようにする。long-poll が常時読んでいる
// 状態に投稿の書き込みが割り込むため、既定のままだと読み手が待たされる。
// この PRAGMA は失敗しても例外を投げず、切り替え後のモード名を返すだけ。
const journalMode = db.prepare('PRAGMA journal_mode = WAL').get();
if (journalMode.journal_mode !== 'wal') {
	log.warn(`WAL に切り替わりませんでした (現在: ${journalMode.journal_mode})`);
}

// 常駐で開いたままなので、統合のあとに残す -wal の大きさに上限を決める (i261007-02)。
// 開いたままの読み取りがあると統合が進まず、大きくなった -wal がそのまま残るため
const JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;
db.exec(`PRAGMA journal_size_limit = ${JOURNAL_SIZE_LIMIT}`);

/*
 * 形は作らない。版の SQL (src/scripts/20_migrate/)だけが形の出どころである。
 *
 * かつてはここに CREATE TABLE IF NOT EXISTS を並べていたが、2 つの困りごとが
 * あったのでやめた。
 *
 *   1. 定義が 2 か所になる。ここと版の SQL が食い違っても静かに動き、
 *      「空の DB から起動したときだけ形が違う」ことになる
 *   2. 読み込むだけで本番の DB にテーブルが作られる。AICHAT_DATA を立てずに
 *      import すると、版が当たっていない DB に版 3 の形だけが先にできて、
 *      次の起動で「already exists」になり、サーバーが起動しなくなった
 *
 * 版を当てるのは main.mjs の migrate()。この store.mjs が読まれるより前に走る。
 * ここでは「揃っているか」を確かめるだけにする。一覧は tables.mjs にある。
 *
 * 名前で絞らずに全テーブルを引く。かつては IN で絞っていたが、確かめたい名前が
 * REQUIRED_TABLES と SQL の 2 か所に並ぶことになり、上の 1 と同じ困りごとを
 * 抱えていた。sqlite_master の行は 6 件しかないため、全件引く代償は無い。
 */
const found = new Set(
	db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name)
);

/*
 * 古い名前のままの DB を見つけたら、そこで止める。
 *
 * 改名の前の DB をそのまま開くと、テーブルはあるのに列が無い状態で動き出し、
 * 最初の読み書きで「no such column」になる。何が起きたか分かりにくい。
 */
if (found.has('users')) {
	throw new Error(
		'この DB は改名前の形です (users テーブルがあります)。' +
			'サーバーを起動し直すと版が当たります (src/server/migrate.mjs)。'
	);
}

const missing = REQUIRED_TABLES.filter((t) => !found.has(t));
if (missing.length > 0) {
	throw new Error(
		`DB の形が揃っていません (足りないテーブル: ${missing.join(' ')})。` +
			'版を当ててから開いてください。サーバーは main.mjs が起動時に当てます。' +
			'テストから使うときは store.mjs を読み込む前に migrate() を呼んでください。'
	);
}

// 接続数は起動した瞬間に実態と合わなくなるため 0 に戻す。
// 履歴と最終在席時刻は残す。
db.exec('UPDATE connectors SET active_connection_count = 0');

const stmt = {
	insertMessage: db.prepare(`
		INSERT INTO messages (room_id, sent_at, from_connector_id, msg_kind, to_connector_id, msg_body, ref_archived_seq, reply_to_msg_seq, msg_id)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`),
	/*
	 * 日ごとの連番を 1 進めて、新しい値を受け取る。台帳は増える一方なので、行を消しても
	 * 番号は重ならない (行を数えて 1 を足す方式は、行が無くなると重なる)
	 */
	nextDayCount: db.prepare(`
		INSERT INTO message_day_counters (message_day, last_count) VALUES (?, 1)
		ON CONFLICT(message_day) DO UPDATE SET last_count = last_count + 1
		RETURNING last_count
	`),
	selectSince: db.prepare(`
		SELECT * FROM messages
		WHERE archived_seq IS NULL AND room_id = ? AND msg_seq > ?
		ORDER BY msg_seq ASC
		LIMIT ?
	`),
	selectLatest: db.prepare(`
		SELECT * FROM messages
		WHERE archived_seq IS NULL AND room_id = ?
		ORDER BY msg_seq DESC
		LIMIT ?
	`),
	selectBefore: db.prepare(`
		SELECT * FROM messages
		WHERE archived_seq IS NULL AND room_id = ? AND msg_seq < ?
		ORDER BY msg_seq DESC
		LIMIT ?
	`),
	selectAll: db.prepare('SELECT * FROM messages ORDER BY msg_seq ASC'),
	selectRooms: db.prepare(`
		SELECT room_id, COUNT(*) AS msg_count, MAX(msg_seq) AS last_msg_seq
		FROM messages
		WHERE archived_seq IS NULL
		GROUP BY room_id
		ORDER BY room_id
	`),
	maxSeq: db.prepare(
		'SELECT COALESCE(MAX(msg_seq), 0) AS max_seq FROM messages WHERE archived_seq IS NULL AND room_id = ?'
	),
	seqBefore: db.prepare(
		'SELECT COALESCE(MAX(msg_seq), 0) AS seq FROM messages WHERE archived_seq IS NULL AND room_id = ? AND sent_at < ?'
	),
	/*
	 * 片付けた行は主キーの枠を占め続ける (connector_id が主キー)。INSERT は必ず
	 * DO UPDATE に落ちるので、archived_seq = NULL に戻さないと、読み出し側の
	 * archived_seq IS NULL に弾かれて「書けるのに読めない行」になる。
	 *
	 * 繋ぎ直したら復活させるのが筋である。片付けは過去のものを隠すためで、
	 * その ID が二度と使えなくなることではない。
	 */
	upsertConnector: db.prepare(`
		INSERT INTO connectors (connector_id, connector_role, first_joined_at, last_active_at, active_connection_count)
		VALUES (?, ?, ?, ?, 0)
		ON CONFLICT(connector_id) DO UPDATE SET
			connector_role      = excluded.connector_role,
			last_active_at = excluded.last_active_at,
			archived_seq   = NULL
	`),
	touchConnector: db.prepare(`
		INSERT INTO connectors (connector_id, connector_role, first_joined_at, last_active_at, active_connection_count)
		VALUES (?, ?, ?, ?, 0)
		ON CONFLICT(connector_id) DO UPDATE SET
			last_active_at = excluded.last_active_at,
			archived_seq   = NULL
	`),
	addConnection: db.prepare(`
		UPDATE connectors
		SET active_connection_count = active_connection_count + 1, last_active_at = ?
		WHERE connector_id = ?
	`),
	removeConnection: db.prepare(`
		UPDATE connectors
		SET active_connection_count = MAX(0, active_connection_count - 1), last_active_at = ?
		WHERE connector_id = ?
	`),
	selectConnectors: db.prepare('SELECT * FROM connectors WHERE archived_seq IS NULL ORDER BY last_active_at DESC'),
	selectConnector: db.prepare('SELECT * FROM connectors WHERE archived_seq IS NULL AND connector_id = ?'),
	setLastActiveAt: db.prepare('UPDATE connectors SET last_active_at = ? WHERE connector_id = ?'),
	selectCursor: db.prepare('SELECT msg_seq, acked_seq FROM cursors WHERE archived_seq IS NULL AND connector_id = ? AND room_id = ?'),
	/*
	 * cursors も同じ。主キーは (connector_id, room_id) で、片付けた行が枠を占める。
	 *
	 * 戻さないと getCursor が毎回 null を返し、server.mjs の
	 * getCursor(...) ?? getMaxSeq(...) が「いまの最大値」を起点にする。
	 * 待受けを張っていない間の発言を黙って飛ばすことになる。
	 *
	 * acked_seq (確定済み位置)は ON CONFLICT では触らない。新規行だけ
	 * VALUES の acked_seq をそのまま入れる (呼び出し側が msg_seq と同じ
	 * 値を渡すため、初参加時点では「未確定の繰り越し」が無い状態になる)。
	 */
	upsertCursor: db.prepare(`
		INSERT INTO cursors (connector_id, room_id, msg_seq, acked_seq, updated_at)
		VALUES (?, ?, ?, ?, ?)
		ON CONFLICT(connector_id, room_id) DO UPDATE SET
			msg_seq      = excluded.msg_seq,
			updated_at   = excluded.updated_at,
			archived_seq = NULL
	`),
	updateAcked: db.prepare(`
		UPDATE cursors SET acked_seq = ?
		WHERE archived_seq IS NULL AND connector_id = ? AND room_id = ? AND acked_seq < ?
	`),
	selectCursorsOf: db.prepare('SELECT * FROM cursors WHERE archived_seq IS NULL AND connector_id = ? ORDER BY room_id'),
	// 出入りの記録のうち、いちばん新しいもの。繋いだときに、戻りを記録するかを決める
	selectLastMove: db.prepare(`
		SELECT msg_kind FROM messages
		WHERE archived_seq IS NULL AND room_id = ? AND from_connector_id = ? AND msg_kind IN ('join', 'leave')
		ORDER BY msg_seq DESC
		LIMIT 1
	`),
	selectRange: db.prepare(
		'SELECT * FROM messages WHERE room_id = ? AND msg_seq > ? AND msg_seq <= ? AND archived_seq IS NULL ORDER BY msg_seq'
	),
};

/** 取得件数を 1〜上限に収める */
function clampLimit(limit, fallback) {
	const n = Number(limit ?? fallback);
	if (!Number.isFinite(n)) return fallback;
	return Math.min(Math.max(Math.trunc(n), 1), MAX_HISTORY_LIMIT);
}

/*
 * 返信先の msg_id。返信先は片付けられていても行が残るので、archived_seq では絞らない
 * (stmt の外に置く。stmt の読み出しは archived_seq IS NULL を持つ決まりで、試験が見ている)
 */
const selectMsgIdBySeq = db.prepare('SELECT msg_id FROM messages WHERE msg_seq = ?');
const selectSeqByMsgId = db.prepare('SELECT msg_seq FROM messages WHERE msg_id = ?');

/** 行に reply_to_msg_id を足す (返信でなければ null)。行そのものを書き換えて返す */
function withReplyId(row) {
	row.reply_to_msg_id =
		row.reply_to_msg_seq == null ? null : (selectMsgIdBySeq.get(row.reply_to_msg_seq)?.msg_id ?? null);
	return row;
}

/**
 * 発言の指し方 (msg_id か msg_seq) を msg_seq にする。無ければ null。
 * 形で決める: m + 6 桁 + - + nn なら msg_id、数字だけなら msg_seq。ほかは null。
 * 片付け済みの発言も引く (行は消えないため)。
 */
export function resolveMessageRef(ref) {
	const text = String(ref ?? '').trim();
	if (parseMsgId(text)) return selectSeqByMsgId.get(text)?.msg_seq ?? null;
	if (/^\d+$/.test(text)) {
		const seq = Number(text);
		return selectMsgIdBySeq.get(seq) ? seq : null;
	}
	return null;
}

/**
 * メッセージを 1 件積む。積んだ行をそのまま返す。
 * 台帳の更新と書き込みは 1 つのトランザクション。msg_id は台帳の値から作る。
 * @returns {object} 採番された msg_seq・msg_id を含む行
 */
export function addMessage({ roomId, fromConnectorId, kind = 'say', toConnectorId = null, body, refArchivedSeq = null, replyToMsgSeq = null }) {
	const sentAt = nowJst();
	const day = dayOfSentAt(sentAt);
	let result;
	let msgId;
	db.exec('BEGIN IMMEDIATE');
	try {
		msgId = makeMsgId(day, Number(stmt.nextDayCount.get(day).last_count));
		result = stmt.insertMessage.run(roomId, sentAt, fromConnectorId, kind, toConnectorId, body, refArchivedSeq, replyToMsgSeq, msgId);
		db.exec('COMMIT');
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
	if (kind === 'join' || kind === 'leave') lastMoves.set(moveKey(roomId, fromConnectorId), kind);
	return withReplyId({
		msg_id: msgId,
		msg_seq: Number(result.lastInsertRowid),
		room_id: roomId,
		sent_at: sentAt,
		from_connector_id: fromConnectorId,
		msg_kind: kind,
		to_connector_id: toConnectorId,
		msg_body: body,
		archived_seq: null,
		ref_archived_seq: refArchivedSeq,
		reply_to_msg_seq: replyToMsgSeq,
	});
}

/** since より新しいメッセージを古い順で返す */
export function getSince(roomId, since, limit) {
	return stmt.selectSince.all(roomId, Number(since) || 0, clampLimit(limit, MAX_HISTORY_LIMIT)).map(withReplyId);
}

/** 直近 limit 件を古い順で返す \(画面の初期表示に使う\) */
export function getLatest(roomId, limit) {
	return stmt.selectLatest.all(roomId, clampLimit(limit, 50)).reverse().map(withReplyId);
}

/** before より古いメッセージを古い順で返す \(遡りに使う\) */
export function getBefore(roomId, before, limit) {
	return stmt.selectBefore.all(roomId, Number(before), clampLimit(limit, 50)).reverse().map(withReplyId);
}

/**
 * 期間・検索・差出人・種類で絞り込んで返す (recent の --since 系と、画面の履歴)。古い順。
 *
 * 条件は渡された分だけ足す。組み合わせが多いため、あらかじめ
 * 用意した prepared statement では足りず、呼ぶたびに組み立てる。
 * recent は連打されるものではないので、都度の prepare で困らない。
 *
 * exclude (除く msg_kind)と beforeSeq (msg_seq のページ送り)は画面が使う (i261227-07)。
 * 除いてから件数を数えるので、直近が出入りの行ばかりでも発言が limit 件まで返る。
 *
 * @param {string} roomId
 * @param {{ sinceTs?: string, beforeTs?: string, find?: string, from?: string,
 *           exclude?: Set<string>, beforeSeq?: number | null, limit?: number }} opts
 */
export function getFiltered(roomId, { sinceTs, beforeTs, find, from, exclude, beforeSeq, limit } = {}) {
	const clauses = ['archived_seq IS NULL', 'room_id = ?'];
	const params = [roomId];

	if (beforeSeq != null) {
		clauses.push('msg_seq < ?');
		params.push(beforeSeq);
	}
	if (exclude?.size > 0) {
		clauses.push(`msg_kind NOT IN (${[...exclude].map(() => '?').join(', ')})`);
		params.push(...exclude);
	}

	if (sinceTs) {
		clauses.push('sent_at >= ?');
		params.push(sinceTs);
	}
	if (beforeTs) {
		clauses.push('sent_at < ?');
		params.push(beforeTs);
	}
	if (find) {
		/*
		 * | で区切ると OR 検索になる (--find "rule|ルール")。前後の空白は trim し、
		 * 空項 ("rule|" の末尾など)は無視する。1 語だけのときは今までどおり。
		 *
		 * 大文字小文字は SQLite の LIKE が ASCII を既定で区別しない (実測済み)。
		 * 日本語には大小の区別が無いので、この点はどちらにしろ影響しない。
		 */
		const terms = String(find)
			.split('|')
			.map((t) => t.trim())
			.filter((t) => t.length > 0);

		if (terms.length > 0) {
			// % _ \ を \ でエスケープし、LIKE のワイルドカードとして働かないようにする。
			// エスケープしないと --find "50%" が「50 のあと何でも」に化ける。
			clauses.push(`(${terms.map(() => "msg_body LIKE ? ESCAPE '\\'").join(' OR ')})`);
			for (const term of terms) params.push(`%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
		}
	}
	if (from) {
		clauses.push('from_connector_id = ?');
		params.push(from);
	}

	params.push(clampLimit(limit, 50));

	return db
		.prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY msg_seq DESC LIMIT ?`)
		.all(...params)
		.reverse()
		.map(withReplyId);
}

/** 全メッセージ。dump 用 */
export function getAllMessages() {
	return stmt.selectAll.all().map(withReplyId);
}

/** そのルームの現在位置。1 件も無ければ 0 */
export function getMaxSeq(roomId) {
	return stmt.maxSeq.get(roomId).max_seq;
}

/** ts より前の最後の msg_seq。1 件も無ければ 0 \(i260920-01: 初回の起点計算に使う\) */
export function getSeqBefore(roomId, ts) {
	return stmt.seqBefore.get(roomId, ts).seq;
}

/**
 * ルームの一覧。件数の多寡によらず、既定のルームは必ず含める。
 * ルームを表すテーブルは持たず、メッセージに現れた room_id を数え上げる。
 */
export function listRooms() {
	const rooms = stmt.selectRooms.all();
	if (!rooms.some((r) => r.room_id === DEFAULT_ROOM)) {
		rooms.unshift({ room_id: DEFAULT_ROOM, msg_count: 0, last_msg_seq: 0 });
	}
	return rooms;
}

/** 参加登録。role も更新する */
export function joinConnector(connectorId, role) {
	const at = nowJst();
	stmt.upsertConnector.run(connectorId, role, at, at);
	return stmt.selectConnector.get(connectorId);
}

/**
 * 最終アクセス時刻を更新する。行が無ければ作る。
 * join を経ずに投稿された場合に備えるため、そのときの role は fallbackRole を使う。
 */
export function touchConnector(connectorId, fallbackRole = 'ai') {
	const at = nowJst();
	stmt.touchConnector.run(connectorId, fallbackRole, at, at);
}

/** 接続を 1 本増やす \(long-poll / SSE の開始時) */
export function addConnection(connectorId) {
	stmt.addConnection.run(nowJst(), connectorId);
}

/** 接続を 1 本減らす \(long-poll / SSE の終了時) */
export function removeConnection(connectorId) {
	stmt.removeConnection.run(nowJst(), connectorId);
}

/** 参加者を最終アクセスの新しい順で返す */
export function listConnectors() {
	return stmt.selectConnectors.all();
}

// --- どこまで読んだか ---

/**
 * 記録されている位置 (配信済み)。まだ一度も読んでいなければ null。
 * 呼び出し側は null のときの既定 (多くは「参加した時点」)を自分で決める。
 */
export function getCursor(connectorId, roomId) {
	const row = stmt.selectCursor.get(connectorId, roomId);
	return row ? row.msg_seq : null;
}

/**
 * 配信済み位置を記録する。
 *
 * acked_seq (確定済み位置)は新規行のときだけ msg_seq と同じ値で入る
 * (初参加時点では「未確定の繰り越し」が無い状態にするため)。
 * 既存行では upsertCursor の ON CONFLICT が acked_seq に触れないので、
 * 確定済み位置はここでは変わらない。
 */
export function setCursor(connectorId, roomId, msgSeq) {
	stmt.upsertCursor.run(connectorId, roomId, msgSeq, msgSeq, nowJst());
}

/**
 * 確定済み位置 (acked_seq)。まだ一度も読んでいなければ null
 * (getCursor と同じく、呼び出し側が既定を決める)。
 */
export function getAckedSeq(connectorId, roomId) {
	const row = stmt.selectCursor.get(connectorId, roomId);
	return row ? row.acked_seq : null;
}

/**
 * 確定済み位置を進める (i260917-01 の /api/ack)。
 * 後退はしない (acked_seq < msgSeq の行だけを更新する WHERE 句で守る)。
 * @returns {boolean} 実際に進んだか
 */
export function setAcked(connectorId, roomId, msgSeq) {
	const result = stmt.updateAcked.run(msgSeq, connectorId, roomId, msgSeq);
	return result.changes > 0;
}

/**
 * (sinceSeq, uptoSeq] の範囲のメッセージを古い順で返す。
 * pending (配信済みだが未確定の分)を取り出すのに使う。
 */
export function getRange(roomId, sinceSeq, uptoSeq) {
	if (sinceSeq >= uptoSeq) return [];
	return stmt.selectRange.all(roomId, sinceSeq, uptoSeq).map(withReplyId);
}

/*
 * 最後の出入りの覚え。`ルーム|ID` → 'join' | 'leave' | null (記録が無い)。
 *
 * 待受けは 240 秒ごとと、発言を受け取るたびに繋ぎ直し、そのたびに引く。出入りの記録が
 * 無い ID では、そのルームを全部見ることになる (5 万件で 28 ms)。ID ごとに 1 回で済ませる。
 *
 * 発言を書き換えるのはこのファイルだけなので、追加では更新し、片付け・戻し・改名では
 * まとめて捨てる。どちらも忘れると、戻りの記録が漏れるか、何度も積まれる。
 */
const lastMoves = new Map();
const moveKey = (roomId, connectorId) => `${roomId}|${connectorId}`;

/** そのルームで、その参加者が最後に残した出入りの種類。無ければ null */
export function getLastMove(roomId, connectorId) {
	const key = moveKey(roomId, connectorId);
	if (!lastMoves.has(key)) {
		lastMoves.set(key, stmt.selectLastMove.get(roomId, connectorId)?.msg_kind ?? null);
	}
	return lastMoves.get(key);
}

/** その参加者の全ルーム分の位置。診断用 */
export function listCursors(connectorId) {
	return stmt.selectCursorsOf.all(connectorId);
}

/** 参加者を 1 人取得する */
export function getConnector(connectorId) {
	return stmt.selectConnector.get(connectorId);
}

// --- 片付ける (archive) ---

/**
 * 片付ける前に、何がどれだけ消えるかを数える。
 *
 * 先に見せてから確かめさせるため。件数が思っていたより多ければ、そこで気づける。
 *
 * @param {'message'|'connector'|'room'} kind
 * @param {string} id 対象。message なら msg_id か msg_seq、connector なら ID、room ならルーム名
 * @param {boolean} withMessages connector のとき、その参加者の発言も含めるか
 */
export function previewArchive(kind, id, withMessages = false) {
	if (kind === 'message') {
		const row = db
			.prepare('SELECT * FROM messages WHERE archived_seq IS NULL AND msg_seq = ?')
			.get(resolveMessageRef(id) ?? 0);
		return { messages: row ? 1 : 0, cursors: 0, connectors: 0, first: row?.sent_at ?? null, last: row?.sent_at ?? null };
	}

	if (kind === 'room') {
		const m = db
			.prepare(
				'SELECT COUNT(*) AS n, MIN(sent_at) AS first, MAX(sent_at) AS last FROM messages WHERE archived_seq IS NULL AND room_id = ?'
			)
			.get(id);
		const c = db
			.prepare('SELECT COUNT(*) AS n FROM cursors WHERE archived_seq IS NULL AND room_id = ?')
			.get(id);
		return { messages: Number(m.n), cursors: Number(c.n), connectors: 0, first: m.first, last: m.last };
	}

	// connector
	const c = db
		.prepare('SELECT COUNT(*) AS n FROM connectors WHERE archived_seq IS NULL AND connector_id = ?')
		.get(id);
	const cur = db
		.prepare('SELECT COUNT(*) AS n FROM cursors WHERE archived_seq IS NULL AND connector_id = ?')
		.get(id);
	const m = withMessages
		? db
				.prepare(
					'SELECT COUNT(*) AS n, MIN(sent_at) AS first, MAX(sent_at) AS last FROM messages WHERE archived_seq IS NULL AND from_connector_id = ?'
				)
				.get(id)
		: { n: 0, first: null, last: null };

	return {
		messages: Number(m.n),
		cursors: Number(cur.n),
		connectors: Number(c.n),
		first: m.first,
		last: m.last,
	};
}

/**
 * 片付ける。archives に 1 行足し、対象の archived_seq にその番号を入れる。
 *
 * 1 回の操作を 1 つの番号で束ねる。戻すときはその番号を指定すれば済む。
 * すべて 1 つのトランザクションで行う。途中で失敗したら何も片付かない。
 *
 * @returns {{archived_seq: number, counts: object, description: string}}
 */
export function archive({ kind, id, withMessages = false, byConnectorId, description }) {
	const counts = previewArchive(kind, id, withMessages);
	const at = nowJst();

	db.exec('BEGIN IMMEDIATE');
	try {
		const inserted = db
			.prepare(
				`INSERT INTO archives (archived_at, archived_connector_id, archive_kind, archive_id, description)
				 VALUES (?, ?, ?, ?, ?)`
			)
			.run(at, byConnectorId, kind, String(id), description);
		const seq = Number(inserted.lastInsertRowid);

		if (kind === 'message') {
			db.prepare('UPDATE messages SET archived_seq = ? WHERE archived_seq IS NULL AND msg_seq = ?').run(
				seq,
				resolveMessageRef(id) ?? 0
			);
		} else if (kind === 'room') {
			db.prepare('UPDATE messages SET archived_seq = ? WHERE archived_seq IS NULL AND room_id = ?').run(seq, id);
			db.prepare('UPDATE cursors SET archived_seq = ? WHERE archived_seq IS NULL AND room_id = ?').run(seq, id);
		} else {
			db.prepare('UPDATE connectors SET archived_seq = ? WHERE archived_seq IS NULL AND connector_id = ?').run(
				seq,
				id
			);
			db.prepare('UPDATE cursors SET archived_seq = ? WHERE archived_seq IS NULL AND connector_id = ?').run(seq, id);
			if (withMessages) {
				db.prepare(
					'UPDATE messages SET archived_seq = ? WHERE archived_seq IS NULL AND from_connector_id = ?'
				).run(seq, id);
			}
		}

		db.exec('COMMIT');
		lastMoves.clear();
		return { archived_seq: seq, counts, description, archived_at: at };
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

/**
 * 戻す。その番号で片付けたものを、まとめて生かし直す。
 *
 * archives の行も消す。番号が残っていると「戻したのにまだある」ことになる。
 *
 * @returns {{restored: number, row: object} | null} 番号が無ければ null
 */
export function restore(archivedSeq) {
	const seq = Number(archivedSeq);
	const row = db.prepare('SELECT * FROM archives WHERE archived_seq = ?').get(seq);
	if (!row) return null;

	db.exec('BEGIN IMMEDIATE');
	try {
		let restored = 0;
		for (const table of ['messages', 'cursors', 'connectors']) {
			const r = db.prepare(`UPDATE ${table} SET archived_seq = NULL WHERE archived_seq = ?`).run(seq);
			restored += Number(r.changes);
		}
		db.prepare('DELETE FROM archives WHERE archived_seq = ?').run(seq);
		db.exec('COMMIT');
		lastMoves.clear();
		return { restored, row };
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

/**
 * 参加者の ID を付け替える前に、何が書き換わるかを数える。
 *
 * 居ない ID でも 0 件で返す。例外にしない (呼ぶ側が「0 件なので断る」と
 * 決められるようにするため)。
 *
 * @returns {{connectors: number, cursors: number, messages_from: number,
 *            messages_to: number, archives: number, archive_targets: number}}
 */
export function previewRename(fromId) {
	const count = (sql) => Number(db.prepare(sql).get(fromId).n);
	return {
		connectors: count('SELECT COUNT(*) AS n FROM connectors WHERE connector_id = ?'),
		cursors: count('SELECT COUNT(*) AS n FROM cursors WHERE connector_id = ?'),
		messages_from: count('SELECT COUNT(*) AS n FROM messages WHERE from_connector_id = ?'),
		messages_to: count('SELECT COUNT(*) AS n FROM messages WHERE to_connector_id = ?'),
		// 本文の @旧ID。前方一致を落とすため、数えるのも実際の置き換えと同じ判定で行う
		messages_body: countBodyMentions(fromId),
		archives: count('SELECT COUNT(*) AS n FROM archives WHERE archived_connector_id = ?'),
		archive_targets: count(
			"SELECT COUNT(*) AS n FROM archives WHERE archive_kind = 'connector' AND archive_id = ?"
		),
	};
}

/** 本文に @旧ID を含む発言の数。前方一致 \(@id-2 など\)は数えない */
function countBodyMentions(fromId) {
	const like = `%@${fromId.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
	const rows = db
		.prepare("SELECT msg_body FROM messages WHERE msg_body LIKE ? ESCAPE '\\'")
		.all(like);
	const pattern = new RegExp(`@${escapeRegExp(fromId)}(?![A-Za-z0-9_.-])`);
	return rows.filter((r) => pattern.test(r.msg_body)).length;
}

/**
 * 参加者の ID を付け替える。
 *
 * ID は 4 つのテーブルに散っている。1 つでも漏らすと、
 *
 *   connectors を漏らす … 発言は見えるのに参加者一覧にいない
 *   cursors を漏らす   … 読んだ位置を失い、次の待受けが「今から」になる
 *   messages を漏らす  … 過去の発言だけ古い名前で残る (宛先も同じ)
 *   archives を漏らす  … 片付けた記録の中だけ古い名前で残り、戻す判断ができない
 *
 * のいずれかが起きる。手で SQL を書いていたときは、この洗い出しを毎回
 * やり直していた (i260909-02)。
 *
 * すべて 1 つのトランザクションで行う。途中で失敗したら何も変わらない。
 *
 * 【片付け済みの ID も「使われている」とみなす】
 * 片付けた参加者は connectors に行が残り、主キーの枠を占め続ける
 * (archived_seq が入るだけ)。読み出しには出ないので空いて見えるが、
 * そこへ付け替えると主キーが衝突する。
 *
 * 【merge: 既にある ID へまとめる (i261110-02)】
 * プロジェクトの置き場を移すと、新しい置き場のセッションが先に新しい ID で
 * 発言する。そのあとで古い ID の記録を寄せるには、使われている ID へ
 * まとめるしかない。打ち間違えた ID に黙ってまとまらないよう、merge を
 * 明示したときだけ行う (23-A)。まとめるときは
 *
 *   connectors … 旧 ID の行を消す。参加した時刻は古いほう、最後に動いた
 *                時刻は新しいほうを新しい ID の行に残す
 *   cursors    … 同じルームに両方あれば、進んでいるほうを残す (24-A)。
 *                遅れているほうを残すと、読んだ発言がまとめて届き直す
 *
 * 片付け済みの ID へはまとめない。片付けた記録の中へ生きた発言を混ぜると、
 * restore したときの戻り方が読めなくなる。
 *
 * @param {{merge?: boolean}} [options]
 * @returns {object | null} 旧 ID がどこにも無ければ null
 * @throws 新しい ID が既に使われているとき (merge なし、または片付け済み)、旧と新が同じとき
 */
export function renameConnector(fromId, toId, { merge = false } = {}) {
	if (fromId === toId) throw new Error(`同じ ID には付け替えられません: ${fromId}`);

	const counts = previewRename(fromId);
	const total =
		counts.connectors + counts.cursors + counts.messages_from + counts.messages_to +
		counts.archives + counts.archive_targets;
	if (total === 0) return null;

	// 片付け済みも含めて見る。archived_seq IS NULL では枠を見落とす
	const target = db.prepare('SELECT archived_seq FROM connectors WHERE connector_id = ?').get(toId);
	if (target && !merge) throw new Error(`その ID は既に使われています: ${toId}`);
	if (target && target.archived_seq != null) {
		throw new Error(`その ID は片付け済みなので、まとめられません: ${toId}`);
	}

	db.exec('BEGIN IMMEDIATE');
	try {
		const run = (sql) => Number(db.prepare(sql).run(toId, fromId).changes);
		const result = {
			connectors: target ? mergeConnectorRow(fromId, toId) : run('UPDATE connectors SET connector_id = ? WHERE connector_id = ?'),
			cursors: target ? mergeCursors(fromId, toId) : run('UPDATE cursors SET connector_id = ? WHERE connector_id = ?'),
			messages_from: run('UPDATE messages SET from_connector_id = ? WHERE from_connector_id = ?'),
			messages_to: run('UPDATE messages SET to_connector_id = ? WHERE to_connector_id = ?'),
			messages_body: renameInBodies(fromId, toId),
			archives: run('UPDATE archives SET archived_connector_id = ? WHERE archived_connector_id = ?'),
			archive_targets: run(
				"UPDATE archives SET archive_id = ? WHERE archive_kind = 'connector' AND archive_id = ?"
			),
		};
		db.exec('COMMIT');
		lastMoves.clear();
		return result;
	} catch (err) {
		db.exec('ROLLBACK');
		throw err;
	}
}

/**
 * まとめるときの connectors。旧 ID の行を消し、時刻だけを新しい ID の行へ寄せる。
 * 時刻は yyyy/mm/dd hh:mm:ss.mmm の固定長なので、文字列の大小がそのまま前後になる。
 * @returns {number} 消した旧 ID の行の数
 */
function mergeConnectorRow(fromId, toId) {
	db.prepare(
		`UPDATE connectors AS n
		 SET first_joined_at = MIN(n.first_joined_at, o.first_joined_at),
		     last_active_at  = MAX(n.last_active_at,  o.last_active_at)
		 FROM connectors AS o
		 WHERE n.connector_id = ? AND o.connector_id = ?`
	).run(toId, fromId);
	return Number(db.prepare('DELETE FROM connectors WHERE connector_id = ?').run(fromId).changes);
}

/**
 * まとめるときの cursors。同じルームに両方あれば進んでいるほうを残し、
 * 旧 ID にしか無いルームは付け替える。
 *
 * acked_seq の NULL は「まだ確定していない」を表すので、MAX() に渡さない
 * (SQLite の MAX は引数に NULL があると NULL を返し、確定済み位置を失う)。
 * @returns {number} 旧 ID の行のうち、寄せた ・ 付け替えた数
 */
function mergeCursors(fromId, toId) {
	db.prepare(
		`UPDATE cursors AS n
		 SET msg_seq    = MAX(n.msg_seq, o.msg_seq),
		     acked_seq  = CASE WHEN n.acked_seq IS NULL THEN o.acked_seq
		                       WHEN o.acked_seq IS NULL THEN n.acked_seq
		                       ELSE MAX(n.acked_seq, o.acked_seq) END,
		     updated_at = MAX(n.updated_at, o.updated_at)
		 FROM cursors AS o
		 WHERE n.connector_id = ? AND o.connector_id = ? AND o.room_id = n.room_id`
	).run(toId, fromId);
	const merged = Number(
		db.prepare(
			`DELETE FROM cursors
			 WHERE connector_id = ? AND room_id IN (SELECT room_id FROM cursors WHERE connector_id = ?)`
		).run(fromId, toId).changes
	);
	const moved = Number(db.prepare('UPDATE cursors SET connector_id = ? WHERE connector_id = ?').run(toId, fromId).changes);
	return merged + moved;
}

/**
 * 本文に書かれた @旧ID を新しい ID にする。
 *
 * 名指しは to_connector_id に入るが、本文へ自分で @相手 と書く形も普通に使う。
 * 列だけ直すと、過去のやり取りだけ古い名前で残り、検索も当たらなくなる。
 *
 * 【前方一致では置き換えない】
 * SQL の REPLACE() は境界を見ないので、@project-a を直すつもりで @project-aa
 * まで壊す。共通ルールも「前方一致では探さない」と明記している (待受けの
 * 検索式で実際に事故になった)。ID に使える文字が続くときは別物として残す。
 *
 * @returns {number} 書き換えた発言の数
 */
function renameInBodies(fromId, toId) {
	// % _ \ は ID に使えないが、書き方は getFiltered の find と揃えておく
	const like = `%@${fromId.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
	const rows = db
		.prepare("SELECT msg_seq, msg_body FROM messages WHERE msg_body LIKE ? ESCAPE '\\'")
		.all(like);
	if (rows.length === 0) return 0;

	// ID に使える文字 (options.mjs の ID_PATTERN と同じ集合)が続くなら別物
	const pattern = new RegExp(`@${escapeRegExp(fromId)}(?![A-Za-z0-9_.-])`, 'g');
	const update = db.prepare('UPDATE messages SET msg_body = ? WHERE msg_seq = ?');

	let changed = 0;
	for (const row of rows) {
		const next = row.msg_body.replace(pattern, `@${toId}`);
		if (next === row.msg_body) continue;
		update.run(next, row.msg_seq);
		changed++;
	}
	return changed;
}

/** 正規表現の特別な意味を落とす */
function escapeRegExp(value) {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 片付けたものの一覧。新しい順。件数も添える */
export function listArchives() {
	return db
		.prepare(
			`SELECT a.*,
			        (SELECT COUNT(*) FROM messages   WHERE archived_seq = a.archived_seq) AS msg_count,
			        (SELECT COUNT(*) FROM cursors    WHERE archived_seq = a.archived_seq) AS cursor_count,
			        (SELECT COUNT(*) FROM connectors WHERE archived_seq = a.archived_seq) AS connector_count
			 FROM archives a
			 ORDER BY a.archived_seq DESC`
		)
		.all();
}

export function closeDb() {
	db.close();
}

// --- 診断用。設定や状態が意図どおりかを外から確かめる ---

/**
 * 最終アクセス時刻を明示的に書き換える。
 * オンライン判定が猶予をまたぐ様子を、時間を待たずに確かめるために使う。
 */
export function setLastActiveAt(connectorId, at) {
	stmt.setLastActiveAt.run(at, connectorId);
}

/** 現在のジャーナルモード。WAL に切り替わっていることの確認に使う */
export function getJournalSizeLimit() {
	return db.prepare('PRAGMA journal_size_limit').get().journal_size_limit;
}

/** -wal の大きさ (バイト)。無ければ 0 */
export function walSize() {
	try {
		return statSync(`${DB_PATH}-wal`).size;
	} catch {
		return 0;
	}
}

/**
 * -wal を本体へ統合し、0 に縮める (日次の掃除。i261007-02)。
 * 読み取りが開いたままだと統合しきれず、戻り値の先頭 (busy)が 0 にならない。そのときは失敗を返す。
 * 掃除で本処理を止めないよう、例外は投げず、待ちは短くする (終わったら戻す)。
 */
export function truncateWal() {
	const before = db.prepare('PRAGMA busy_timeout').get().timeout;
	try {
		db.exec('PRAGMA busy_timeout = 1000');
		const r = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
		return { ok: r.busy === 0, busy: r.busy, log: r.log, checkpointed: r.checkpointed };
	} catch (err) {
		return { ok: false, error: String(err?.message ?? err) };
	} finally {
		db.exec(`PRAGMA busy_timeout = ${before}`);
	}
}

/** 試験だけが使う。同じ DB を別の接続で開く (読み取りを開いたままにする再現のため) */
export function openReaderForTest() {
	return new DatabaseSync(DB_PATH);
}

export function getJournalMode() {
	return db.prepare('PRAGMA journal_mode').get().journal_mode;
}

/** since 検索の実行計画。インデックスが使われていることの確認に使う */
export function explainSince() {
	return db
		.prepare('EXPLAIN QUERY PLAN SELECT * FROM messages WHERE room_id = ? AND msg_seq > ?')
		.all('public', 0)
		.map((r) => r.detail)
		.join(' / ');
}

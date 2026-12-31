import { sendJson, serveStatic } from './serve.mjs';
import { startListening, setHandler, closeListening } from './listen.mjs';

import {
	PORT, HOSTS, DEFAULT_ROOM, MAX_WAIT_SEC, OFFLINE_CHECK_MS, WORKING_MS, STARTUP_QUIET_MS,
	DEFAULT_HISTORY_LIMIT, MAX_HISTORY_LIMIT,
	VERSION, STARTED_AT, IS_TEST, TEST_ACCESS_TOKEN,
} from './config.mjs';
import { checkBrowserRequest, parseUrl } from './access.mjs';
import { authorizeAdmin, getAdminTokens } from './admin-tokens.mjs';
import { log } from './log.mjs';
import { jstTodayMidnight, jstBefore } from './time.mjs';
import {
	resolveMessageRef,
	addMessage, getSince, getLatest, getBefore, getFiltered, getMaxSeq, getSeqBefore,
	joinConnector, touchConnector, addConnection, removeConnection, listRooms,
	getCursor, setCursor, getAckedSeq, setAcked, getRange, closeDb, getConnector,
	getAllMessages, getLastMove, truncateWal,
} from './store.mjs';
import {
	listPresence, getPresence, STATUS,
	markWorking, clearWorking, hasWorkingMark, isWorking, noteConnected, hasConnected,
} from './presence.mjs';
import { parseMsgId } from './msg-id.mjs';
import {
	waitForMessages, publish,
	addSseClient, removeSseClient, releaseAll,
} from './hub.mjs';
import {
	BadRequest, requireId, optionalId, roomOf, roomsOf, rejectTestNames, optionalMsgSeq,
	requireBody, roleOf, numberOf, excludeOf, readJsonBody,
} from './validate.mjs';
import { broadcastPresence, postSystemMessage } from './broadcast.mjs';
import {
	handleArchive, handleRestore, handleArchives, handleArchivePreview,
	handleRenamePreview, handleRename,
} from './handlers-archive.mjs';

/**
 * サーバー自身が案内を出すときに名乗る名前。
 *
 * 「名乗る ID は project フォルダ名」という決まりに沿う。すでに参加者にいるので
 * 一覧が増えない。専用の名前 (server 等)にすると、接続を持たない参加者が
 * 常にオフラインとして一覧に残り続ける。
 */
export const SERVER_ID = 'ai-chat-lite';

/**
 * 控えの見張り (backup-alert.mjs)。見張っていなければ null (i261227-02)。
 *
 * ここから読み込まず、main.mjs に渡してもらう。見張りが読めなくても、サーバは動く。
 */
let backupWatch = null;

export function setBackupWatch(watch) {
	backupWatch = watch;
}

/**
 * 画面が「控えが古い」の dialog を出した。その日の分がまだなら、見張りが public へ出す。
 *
 * 何度呼ばれても 1 日 1 回なので、相手を確かめない。応答を先に返し、画面を待たせない。
 */
async function handleBackupAlertShown(req, res) {
	await readJsonBody(req);
	sendJson(res, 200, { watching: backupWatch !== null });
	setImmediate(() => backupWatch?.noteShown());
}

/**
 * 返信先を msg_seq にして返す。渡されなければ null。
 *
 * reply_to_msg_id (m{yymmdd}-nn) を優先し、無ければ今までの reply_to_msg_seq を読む
 * (写す前の古い CLI が壊れないように)。msg_id は引いて msg_seq にする。
 * 形の違う値と、行の無い値は断る (msg_seq と違い、引けないものは指す先が決まらない)。
 */
function replyToOf(input) {
	const id = input.reply_to_msg_id;
	if (id === undefined || id === null || id === '') return optionalMsgSeq(input.reply_to_msg_seq);
	if (!parseMsgId(String(id))) {
		throw new BadRequest(`reply_to_msg_id は m{yymmdd}-nn の形です (例 m261117-0c): ${id}`);
	}
	const seq = resolveMessageRef(id);
	if (seq === null) throw new BadRequest(`reply_to_msg_id の発言がありません: ${id}`);
	return seq;
}

/*
 * SSE で繋ぎ直したときに、まとめて流す上限。
 *
 * これを超える分は流さず、truncated を送って画面に履歴を取り直させる。
 * 全部流すと、長く切れていた 1 人のために大量の書き込みが続く
 */
export const SSE_CATCHUP_MAX = 2000;

/**
 * 直前に見たときの在席。offline へ落ちた瞬間を見つけるために覚えておく。
 * サーバーを起動し直すと空になるが、そのときは全員 offline から始まるので
 * 落ちたことにはならない (誤って離脱を流さない)。
 */
const knownStatus = new Map();

/** 在席の見回りを始めた時刻 (ミリ秒)。起動した直後かどうかを決める */
let sweepStartedAt = Date.now();

/**
 * 猶予を過ぎてオフラインになった人を見つけ、離脱をログに積む。
 *
 * 明示的な leave は本人が知らせてくれるが、待受けを張ったまま消えた場合や
 * 画面を閉じ損ねた場合は誰も知らせない。待受け中の AI はメッセージしか見て
 * いないため、ここで積まないと相手が居なくなったことに気づけない。
 *
 * 作業中の相手は grace のままなので、ここには掛からない。10 分を過ぎて落ちたときは、
 * 急に切れた場合と見分けられるよう、理由を添える (i261227-07)。
 *
 * @param {{ now?: number, workingMs?: number, startedAt?: number }} [options]
 *   いまの時刻・作業中とみなす長さ・起動の時刻。試験で、時間を待たずに確かめるために渡す
 */
export function sweepOffline({ now = Date.now(), workingMs = WORKING_MS, startedAt = sweepStartedAt } = {}) {
	const justStarted = now - startedAt < STARTUP_QUIET_MS;
	const gone = [];
	for (const c of listPresence({ now, workingMs })) {
		const id = c.connector_id;
		const before = knownStatus.get(id);
		knownStatus.set(id, c.status);
		const expired = hasWorkingMark(id) && !isWorking(id, { now, workingMs });

		// 初めて見る相手は対象外。起動直後に全員分の離脱が流れるのを防ぐ
		const fell = before && before !== STATUS.OFFLINE && c.status === STATUS.OFFLINE;
		/*
		 * 起動した直後は、まだ繋いでいない相手も対象外。作業中の印は起動で消えるので、
		 * 作業していただけの相手まで「オフラインになりました」と記録してしまう。
		 */
		if (fell && !(justStarted && !hasConnected(id))) {
			gone.push({ id, expired });
		} else if (expired && c.status !== STATUS.GRACE) {
			// 記録しない相手の、期限を過ぎた印。残すと、次に落ちたときの理由を取り違える
			clearWorking(id);
		}
	}

	for (const { id, expired } of gone) {
		const minutes = Math.round(workingMs / 60000);
		const reason = expired ? ` (最後の受け取りか発言から ${minutes} 分、待受けに戻っていません)` : '';
		const body = `${id} がオフラインになりました${reason}`;
		log.info(body);
		// ルームごとの在席は持っていないため、既定のルームに積む
		postSystemMessage(DEFAULT_ROOM, id, 'leave', body);
		if (expired) clearWorking(id);
	}
	// 記録しない変化もある (起動した直後・作業中から一時切断)。変わったときだけ配られる
	broadcastPresence();
	return gone.map((g) => g.id);
}

/**
 * 待受けか画面で繋いだときに呼ぶ。作業中の印を消し、戻ったことを記録する (i261227-07)。
 *
 * 待受けは /api/join を呼ばないので、ここで積まないと、public の最後の行が
 * 「オフラインになりました」のまま残る。
 *
 * 「いまオフラインか」は条件にしない。AI はふつう、発言してから待受けを張るので、
 * 発言した時点でオフラインではなくなり、戻りが漏れる。最後の出入りの記録で決めれば、
 * 張り直すたびに積むこともない。
 *
 * 待たない poll (wait=0)からは呼ばない。間を空けて見に来るだけの相手が、
 * 見に来るたびに「オフライン」と「戻り」の 2 行を積む。
 */
function onAttached(connectorId) {
	noteConnected(connectorId);
	clearWorking(connectorId);
	if (getLastMove(DEFAULT_ROOM, connectorId) === 'leave') {
		postSystemMessage(DEFAULT_ROOM, connectorId, 'join', `${connectorId} の接続が戻りました`);
	}
}

/**
 * 初めて参加するルームの読み始め位置 (i260920-01)。
 *
 * 「その日の 0 時」と「6 時間前」のうち古い方を起点にする。深夜早い時間帯に
 * 初めて繋いだ場合、0 時だけだと直近 1 時間程度しか遡らないため、6 時間前を
 * 下限として併記する。起点より前の最後の msg_seq を「既読」として cursor に
 * 置き、それより新しい分 (起点以降)を未読として届ける。
 */
function initialSeq(roomId) {
	const midnight = jstTodayMidnight();
	const sixHoursAgo = jstBefore(6 * 3600 * 1000);
	const since = midnight < sixHoursAgo ? midnight : sixHoursAgo;
	return getSeqBefore(roomId, since);
}

// --- 各エンドポイント ---

async function handleJoin(req, res) {
	const input = await readJsonBody(req);
	const connectorId = requireId(input.connector_id, 'connector_id');
	const role = roleOf(input.connector_role);
	const roomId = roomOf(input.room_id);
	rejectTestNames(connectorId, roomId);

	const before = getPresence(connectorId);
	joinConnector(connectorId, role);
	noteConnected(connectorId);

	// すでにオンラインだった相手の再接続では通知しない (張り直しのたびに流れてしまう)
	if (!before || before.status === STATUS.OFFLINE) {
		postSystemMessage(roomId, connectorId, 'join', `${connectorId} が参加しました`);
	}
	// 初めてのときだけ、参加した時点を読み始めの位置にする。
	// すでに読んでいる位置があれば触らない (未読を飛ばさないため)
	if (getCursor(connectorId, roomId) === null) setCursor(connectorId, roomId, initialSeq(roomId));

	broadcastPresence();

	sendJson(res, 200, {
		connector_id: connectorId,
		room_id: roomId,
		msg_seq: getMaxSeq(roomId),
		connectors: listPresence(),
	});
}

async function handleSay(req, res) {
	const input = await readJsonBody(req);
	const fromConnectorId = requireId(input.from_connector_id ?? input.connector_id, 'from_connector_id');
	const roomId = roomOf(input.room_id);
	const toConnectorId = optionalId(input.to_connector_id, 'to_connector_id');
	rejectTestNames(fromConnectorId, roomId);
	const body = requireBody(input.msg_body);
	const replyToMsgSeq = replyToOf(input);

	touchConnector(fromConnectorId);
	noteConnected(fromConnectorId);
	const message = addMessage({ roomId, fromConnectorId, kind: 'say', toConnectorId, body, replyToMsgSeq });
	/*
	 * 待受けを張っていない AI の発言は、そこから 10 分を作業中とみなす (決定 72-A)。
	 * 待受け中の発言では印を付けない。付けると、その後に急に切れても 10 分は気づけない。
	 */
	const from = getConnector(fromConnectorId);
	if (from.connector_role === 'ai' && from.active_connection_count === 0) markWorking(fromConnectorId);
	publish(message);
	broadcastPresence();

	sendJson(res, 200, message);
}

/**
 * msg_seq のバリデーション。reply_to_msg_seq とは別に持つ (あちらは省略可、
 * こちらは必須で、メッセージ名も違う)。
 */
function requireMsgSeq(value) {
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1) {
		throw new BadRequest(`msg_seq は 1 以上の整数です: ${value}`);
	}
	return n;
}

/**
 * 確定済み位置 (acked_seq)を進める (i260917-01)。
 *
 * 配信済み位置 (cursors.msg_seq)を超える値は受け付けない。まだ配信して
 * いない分を確定させると、次の poll の pending 計算がずれる。
 */
async function handleAck(req, res) {
	const input = await readJsonBody(req);
	const connectorId = requireId(input.connector_id, 'connector_id');
	const roomId = roomOf(input.room_id);
	const msgSeq = requireMsgSeq(input.msg_seq);

	const deliveredSeq = getCursor(connectorId, roomId);
	if (deliveredSeq === null || msgSeq > deliveredSeq) {
		throw new BadRequest(`msg_seq ${msgSeq} はまだ配信されていません`);
	}

	setAcked(connectorId, roomId, msgSeq);
	sendJson(res, 200, { connector_id: connectorId, room_id: roomId, acked_seq: msgSeq });
}

async function handlePoll(req, res, url) {
	const connectorId = optionalId(url.searchParams.get('connector_id'), 'connector_id');
	const rooms = roomsOf(url.searchParams.get('room_id'));
	const waitSec = Math.min(Math.max(numberOf(url.searchParams.get('wait'), MAX_WAIT_SEC), 0), MAX_WAIT_SEC);
	const exclude = excludeOf(url.searchParams.get('exclude'));
	for (const roomId of rooms) rejectTestNames(connectorId, roomId);

	/*
	 * since を省略したら、サーバーが覚えている位置から続ける。
	 * クライアントが自分で位置を管理しなくて済み、実行した場所にも縛られない。
	 * 明示的に渡された場合はそちらを優先する (ブラウザは自分で管理している)。
	 *
	 * ただし since は数 1 つなので、複数のルームを表せない。受け付けたままにすると
	 * 片方の番号でもう片方を読むことになり、取りこぼしか読み直しが起きる。断る。
	 */
	const sinceParam = url.searchParams.get('since');
	const hasSince = sinceParam !== null && sinceParam !== '';
	if (hasSince && rooms.length > 1) {
		throw new BadRequest('複数のルームを待つときは since を渡せません (サーバーが覚えている位置から続きます)');
	}

	const sinceByRoom = new Map();
	for (const roomId of rooms) {
		sinceByRoom.set(
			roomId,
			hasSince
				? numberOf(sinceParam, 0)
				: connectorId
					? (getCursor(connectorId, roomId) ?? initialSeq(roomId))
					: 0,
		);
	}

	// 待っている間も在席とみなす。接続を保持しているので確実にいる
	let counted = false;
	if (connectorId) {
		touchConnector(connectorId);
		// 待ち始める前に積む。待ち終えてからでは、戻った時刻が記録とずれる。
		// 出入りでも起きる待受け (--with-joins)は、自分の戻りの行も受け取って、すぐに返る
		if (waitSec > 0) onAttached(connectorId);
		addConnection(connectorId);
		counted = true;
		broadcastPresence();
	}

	/*
	 * 数えた接続を戻す。切れたときと、待ち終えたときの両方から呼ぶ。
	 *
	 * close で印を付けるだけにしていたため、実際に減るのは待ち終えた後の
	 * finally だった。そのルームに新着が無ければ最大 240 秒はそのまま数えられ、
	 * オフラインになるのは猶予 90 秒を足した 330 秒後になっていた。
	 * 「90 秒でオフライン」を読んだ側は、相手の生死を読み違える。
	 *
	 * 二重に減らさないよう counted で守る。MAX(0, …) でも下限は守られるが、
	 * それに頼ると別の接続の分まで食う
	 */
	const release = () => {
		if (!counted) return;
		counted = false;
		removeConnection(connectorId);
		broadcastPresence();
	};

	/*
	 * 切れたら待機もやめる。印を付けるだけにすると、相手がいないのに
	 * 時間切れまで (既定 240 秒)待機が居座る。
	 */
	let closed = false;
	const cancel = new AbortController();
	req.on('close', () => {
		closed = true;
		release();
		cancel.abort();
	});

	try {
		const { messages, scanned } = await waitForMessages(
			rooms,
			sinceByRoom,
			waitSec * 1000,
			exclude,
			cancel.signal
		);
		if (closed) return;

		/*
		 * 新着を渡すと待受けは終わる。相手はこれから読んで対応するので、作業中の印を付ける。
		 * 前回分 (pending)だけの応答では、待受けは終わらないので付けない。
		 */
		if (connectorId && messages.length > 0) markWorking(connectorId);

		/*
		 * 走査した所まで読んだものとして記録する。次は since を省略しても続きから届く。
		 *
		 * 除いた分も進める。止めると、張り直した先で同じ join を読み、また除いて待つ。
		 * 1 回で済むはずの走査が毎回積み上がる。
		 *
		 * 位置はルームごとに持つ。片方に届いても、もう片方の位置は動かさない。
		 */
		const roomsOut = rooms.map((roomId) => {
			const since = sinceByRoom.get(roomId);
			const msgSeq = Math.max(scanned.get(roomId) ?? since, since);
			if (connectorId) setCursor(connectorId, roomId, msgSeq);
			return { room_id: roomId, since, msg_seq: msgSeq };
		});

		/*
		 * pending (確定前の繰り越し)は messages とは別枠にする (i260917-01)。
		 * messages の契約 (一度返した内容は二度と出ない)は一切変えない。
		 *
		 * 確定済み位置 (acked_seq)から、今回の poll が始まった時点の
		 * 配信済み位置 (since = 前回までの msg_seq)までの範囲を返す。
		 * 未参加 (connectorId が無い)なら常に空。
		 */
		const pending = connectorId
			? rooms.flatMap((roomId) => {
					const since = sinceByRoom.get(roomId);
					return getRange(roomId, getAckedSeq(connectorId, roomId) ?? since, since);
				})
			: [];

		// 1 つだけのときは、これまでと同じ形も添える。既存の呼び出しを壊さないため
		const body = { rooms: roomsOut, messages, pending };
		if (roomsOut.length === 1) {
			body.room_id = roomsOut[0].room_id;
			body.since = roomsOut[0].since;
			body.msg_seq = roomsOut[0].msg_seq;
		}
		sendJson(res, 200, body);
	} finally {
		release();
	}
}

/**
 * sent_at と同じ形 (yyyy/mm/dd HH:MM:SS.mmm 固定 23 文字)かを確かめて返す。
 *
 * CLI 側 (node 版・C# 版とも)は、期間の書式・未来への丸めを解決したあと
 * 必ずこの形にして渡す。ここでは形だけを見る (値の意味までは踏み込まない)。
 * 直に叩かれたときのために、サーバー側でも軽く確かめておく。
 */
const SENT_AT_RE = /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/;

function tsParam(url, name) {
	const raw = url.searchParams.get(name);
	if (!raw) return null;
	if (!SENT_AT_RE.test(raw)) throw new BadRequest(`${name} の形が正しくありません (yyyy/mm/dd HH:MM:SS.mmm): ${raw}`);
	return raw;
}

function handleHistory(res, url) {
	const roomId = roomOf(url.searchParams.get('room_id'));
	const limit = numberOf(url.searchParams.get('limit'), DEFAULT_HISTORY_LIMIT);
	const beforeParam = url.searchParams.get('before');
	const sinceTs = tsParam(url, 'since_ts');
	const beforeTs = tsParam(url, 'before_ts');
	const find = url.searchParams.get('find') || null;
	const fromConnectorId = optionalId(url.searchParams.get('from_connector_id'), 'from_connector_id');
	const exclude = excludeOf(url.searchParams.get('exclude'));

	/*
	 * 新しい絞り込み (since_ts・before_ts・find・from_connector_id・exclude)のどれか 1 つでも
	 * あれば getFiltered を使う。無ければ今までどおり (before は msg_seq のページ送り)。
	 * 既存の呼び出しはこの 5 つを渡さないので、今までと同じ経路のまま動く。
	 *
	 * exclude は画面が使う。出入りの行を画面で隠すと、直近の 50 件が出入りばかりのときに
	 * 何も出ない。取るときに除けば、発言が 50 件まで届く (i261227-07)。
	 */
	const messages =
		sinceTs || beforeTs || find || fromConnectorId || exclude.size > 0
			? getFiltered(roomId, {
					sinceTs, beforeTs, find, from: fromConnectorId, exclude, limit,
					beforeSeq: beforeParam ? numberOf(beforeParam, 0) : null,
				})
			: beforeParam
				? getBefore(roomId, numberOf(beforeParam, 0), limit)
				: getLatest(roomId, limit);

	sendJson(res, 200, { room_id: roomId, messages });
}

/**
 * その connector が、渡したルームのどれかで「初めての接続」かを返す。
 *
 * wait の起動時に出す案内 (i260909-01)に使う。読むだけで、setCursor は
 * 呼ばない (poll と違い、待たない・進めない)。何度呼んでも同じ答えを返す。
 */
function handleCursorStatus(res, url) {
	const connectorId = requireId(url.searchParams.get('connector_id'), 'connector_id');
	const rooms = roomsOf(url.searchParams.get('room_id'));
	const roomsOut = rooms.map((roomId) => ({ room_id: roomId, first_time: getCursor(connectorId, roomId) === null }));
	sendJson(res, 200, { rooms: roomsOut, first_time: roomsOut.some((r) => r.first_time) });
}

/**
 * 全件を書き出す。ルームで絞らず、片付けたものも含める。
 *
 * /api/history とは用途が違う。history は読むための道で、片付けたものを
 * 出さない絞り込みがそこに掛かっている。同じ入口に「含める」旗を足すと、
 * 旗の付け忘れ・付きすぎで結果が変わる経路が読む道の中にできてしまう。
 *
 * こちらは中身を目視・grep するためのもの。archived_seq も一緒に返すので、
 * どれが片付けられたものかは受け取った側で分かる。
 */
function handleDump(res) {
	const messages = getAllMessages();
	sendJson(res, 200, { messages, count: messages.length });
}

function handleConnectors(res) {
	sendJson(res, 200, { connectors: listPresence() });
}

function handleRooms(res) {
	sendJson(res, 200, { rooms: listRooms(), default_room: DEFAULT_ROOM });
}

/*
 * どちらの環境として動いているか。
 *
 * 繋いだ側が自分の居場所を確かめられるようにする。テストは投稿の直前にこれを見て、
 * 本番だったら投稿せずに止まる。画面はこれで色を変える。
 */
const ENV_NAME = IS_TEST ? 'test' : 'production';

/**
 * サーバーの版。起動するたびに変わる。
 * ブラウザはこれを見て、中身が入れ替わったら自分を読み直す。
 */
function handleVersion(res) {
	// 通常の応答に切り替わっているのでメンテナンス中ではない。
	// 項目の形をメンテナンス中と揃えておくと、読む側が分岐せずに済む
	sendJson(res, 200, {
		version: VERSION,
		started_at: STARTED_AT,
		env: ENV_NAME,
		maintenance: false,
		maintenance_since: '',
		maintenance_reason: '',
	});
}

/**
 * 離脱を知らせる。ただし、すぐには積まない。
 *
 * ブラウザは pagehide で /api/leave を送るが、この行事は画面を閉じたときだけで
 * なく「リロード」でも起きる。呼ばれた時点で積むと、リロードのたびに
 * 「離脱しました」が並ぶ (実測でリロード 3 回につき 3 件)。
 *
 * pagehide からは閉じたのかリロードなのか区別できない。区別できるのは
 * サーバー側で、少し待って接続が戻ってくるかを見ればよい。リロードなら
 * 1 秒ほどで繋ぎ直す。
 *
 * 検討した他の案:
 *   案C 積むのをやめ、sweepOffline() だけに任せる。単純だが、閉じてから
 *       記録されるまで猶予の 90 秒がかかる
 *   案E ブラウザが sessionStorage に印を置き、次の onload で 5 秒以内なら
 *       リロードだったと判断する。ただし pagehide の時点で送信は済んでおり、
 *       判定できるのは積まれた後になる。本当に閉じた場合は onload が来ないため
 *       送る機会も失う
 */
const LEAVE_GRACE_MS = Number(process.env.AICHAT_LEAVE_GRACE_MS ?? 5000);

async function handleLeave(req, res) {
	const input = await readJsonBody(req);
	const connectorId = requireId(input.connector_id, 'connector_id');
	const roomId = roomOf(input.room_id);
	rejectTestNames(connectorId, roomId);

	// 在席の表示だけは即座に変える。記録を待たせるのは積む判断だけ
	clearWorking(connectorId);
	broadcastPresence();

	const timer = setTimeout(() => {
		// 戻ってきていれば何もしない。リロードや繋ぎ直しがこれに当たる
		const found = getConnector(connectorId);
		if (found && found.active_connection_count > 0) return;

		postSystemMessage(roomId, connectorId, 'leave', `${connectorId} が離脱しました`);
		broadcastPresence();
	}, LEAVE_GRACE_MS);
	// 終了を妨げない。落とすときに残っていても構わない
	timer.unref?.();

	sendJson(res, 200, { connector_id: connectorId, left: true, grace_ms: LEAVE_GRACE_MS });
}

/**
 * 応答を返してからプロセスを終える。
 *
 * WinSW の onfailure は「異常終了したとき」にだけ再起動する。
 * 終了コード 0 は正常終了とみなされ、サービスは停止したままになる。
 * この違いをそのまま restart と shutdown (CLI のコマンド名。以前は stop) に割り当てている。
 *
 * 管理者権限が要るのはサービスの登録・開始・停止であって、プロセスが自分で
 * 終わることには要らない。そのため、ソースを直したあとの反映を
 * 管理者権限なしで行える。
 */
function scheduleExit(res, code, payload) {
	sendJson(res, 200, payload);

	// テストから叩くときは実際に落とさない
	if (process.env.AICHAT_NO_EXIT === '1') {
		log.warn(`AICHAT_NO_EXIT=1 のため終了しません (本来なら終了コード ${code})`);
		return;
	}

	// 応答が相手に届いてから終える
	setTimeout(() => {
		releaseAll();

		/*
		 * DB を閉じてから終える。閉じないと WAL の内容が本体に統合されず、
		 * chat.db-wal と chat.db-shm が残る。しかも発言の大半はその -wal 側に
		 * 残るため、chat.db だけを持ち出しても中身が空になる。
		 * 実測では、閉じれば 3 ファイルが 1 つにまとまり、閉じなければ
		 * 4 KB の本体と 2.2 MB の -wal が残った。
		 */
		try {
			closeDb();
		} catch (err) {
			// 閉じられなくても終了は続ける。次の起動で SQLite が復旧する
			log.error(`DB を閉じられませんでした: ${err?.message ?? err}`);
		}

		log.warn(`終了コード ${code} で終了します`);
		process.exit(code);
	}, 200);
}

/** WinSW 経由で動いているか。XML の <env> で渡している */
const MANAGED_BY = process.env.AICHAT_MANAGED ?? null;

/**
 * 管理者トークンの発行・一覧・取り消し (i261124-02)。
 *
 * 本文は { action: 'new' | 'list' | 'revoke', name, remote }。値は new の応答でだけ返す。
 * トークンはヘッダだけで受ける (query や cookie では受けない)。
 * Host・Origin・JSON の検査は、handleRequest の checkBrowserRequest が先に済ませている。
 */
async function handleAdminTokens(req, res) {
	const admin = authorizeAdmin(req);
	if (!admin.ok) {
		sendJson(res, admin.status, { error: admin.error });
		return;
	}
	const tokens = getAdminTokens();
	const input = await readJsonBody(req);
	const action = String(input.action ?? '');

	if (action === 'list') {
		sendJson(res, 200, { tokens: tokens.list() });
		return;
	}
	if (action !== 'new' && action !== 'revoke') {
		throw new BadRequest('action は new・list・revoke のどれかです');
	}

	const name = String(input.name ?? '');
	try {
		if (action === 'new') {
			const remote = input.remote === true;
			const value = tokens.issue(name, { remote });
			log.warn(`管理者トークンを発行しました (名前: ${name} / 別の PC から使える: ${remote} / 発行した管理者: ${admin.name})`);
			sendJson(res, 200, { name, remote, value });
			return;
		}
		if (!tokens.revoke(name)) {
			sendJson(res, 404, { error: `${name} という管理者トークンはありません` });
			return;
		}
		log.warn(`管理者トークンを取り消しました (名前: ${name} / 取り消した管理者: ${admin.name})`);
		sendJson(res, 200, { name, revoked: true });
	} catch (err) {
		// 名前の形・重複・local の取り消し。入力の誤りとして返す
		throw new BadRequest(err.message);
	}
}

/**
 * プロセスを終える。再起動するかどうかは終了コードで決まる。
 *
 * 既定を 1 (再起動される側)にしているのは、取り違えたときの被害が小さいため。
 * 0 で止めてしまうと、動かし直すのに管理者権限が要る。
 */
async function handleExit(req, res) {
	/*
	 * POST だけで受ける。
	 *
	 * 以前はブラウザのアドレスバーから叩けるよう GET も受けていたが、本番は
	 * 認証を求めないため、同じ PC のブラウザで <img src="…/api/admin/exit"> を
	 * 含むページを踏むだけでサーバーが止まった。exit_code 0 なら will_restart が
	 * false なので、サービスは起動し直さない (レビュー #21 high 5)。
	 *
	 * 「localhost 限定だから安全」は外部ホストには効くが、同じ PC のブラウザ
	 * 経由には効かない。archive / restore / rename は同じ理由で先に POST 限定に
	 * してあり、exit だけが例外として残っていた。
	 */
	// 管理者トークンを持つ者だけ。本文を読む前に照合する (i261124-02)。
	// 別の PC は、別の PC から使える印の付いたトークンのときだけ通す (i261215-01・決定 63)
	const admin = authorizeAdmin(req);
	if (!admin.ok) {
		sendJson(res, admin.status, { error: admin.error });
		return;
	}

	const input = await readJsonBody(req);
	// ID はログに入るので、他の口と同じ検査を通す
	const who = optionalId(input.connector_id, 'connector_id') ?? '不明';

	const code = Math.trunc(numberOf(input.exit_code, 1));
	if (!Number.isInteger(code) || code < 0 || code > 255) {
		throw new BadRequest('exit_code は 0〜255 の整数です');
	}

	const willRestart = code !== 0;
	log.warn(`終了の要求を受け取りました (要求元: ${who} / 管理者: ${admin.name} / 終了コード ${code} / 接続元: ${req.socket.remoteAddress})`);

	scheduleExit(res, code, {
		exit_code: code,
		will_restart: Boolean(MANAGED_BY) && willRestart,
		managed_by: MANAGED_BY,
		note: !MANAGED_BY
			? 'サービス経由ではないため、このまま終了します'
			: willRestart
				? '異常終了として扱われるため、10 秒後に起動し直します'
				: '正常終了として扱われるため、自動では起動し直しません',
	});
}

function handleEvents(req, res, url) {
	const connectorId = optionalId(url.searchParams.get('connector_id'), 'connector_id');
	const roomId = roomOf(url.searchParams.get('room_id'));
	const since = numberOf(url.searchParams.get('since'), null);

	/*
	 * ここにも検査を置く。
	 *
	 * join / say / poll / leave の 4 か所には入れていたが、SSE だけ抜けて
	 * いた。画面は SSE で繋ぐので、本番で test- を名乗った接続がここから
	 * 通っていた (レビュー #21 medium 9)。
	 *
	 * 実際、本番に test- の参加者が入り込んで痕跡が残った。入口を塞がないと
	 * また入る。ヘッダを返す前に投げること——返した後では 400 にできない。
	 */
	if (connectorId) {
		rejectTestNames(connectorId, roomId);
		// 下の補完より前に積む。自分の戻りの行も、補完で 1 回だけ届く
		touchConnector(connectorId);
		onAttached(connectorId);
	}

	res.writeHead(200, {
		'Content-Type': 'text/event-stream; charset=utf-8',
		'Cache-Control': 'no-store',
		Connection: 'keep-alive',
	});

	const client = {
		roomId,
		send(event, data) {
			res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
		},
	};
	addSseClient(client);

	if (connectorId) addConnection(connectorId);

	/*
	 * 履歴を取ってから繋ぐまでの隙間に届いた分を、まず流す。
	 *
	 * getSince は 1 回で MAX_HISTORY_LIMIT (500)件までしか返さない。1 回だけ
	 * 呼んでいたため、切れている間に 500 件を超えると、その先が永久に届かなかった。
	 * 画面は開いた時点の since を URL に焼き付けるので、繋ぎ直しても同じ所から
	 * 500 件で切れる。読み飛ばしと区別できず、見ている側は欠けに気づけない。
	 *
	 * 500 件ずつ進めて追いつく。多すぎるときは打ち切り、画面に読み直させる
	 */
	if (since !== null) {
		let cursor = Number(since) || 0;
		let sent = 0;
		for (;;) {
			const batch = getSince(roomId, cursor);
			if (batch.length === 0) break;
			for (const message of batch) client.send('message', message);
			sent += batch.length;
			cursor = batch[batch.length - 1].msg_seq;
			// 1 回分に満たなければ追いついた
			if (batch.length < MAX_HISTORY_LIMIT) break;
			if (sent >= SSE_CATCHUP_MAX) {
				/*
				 * バッチが満杯のまま上限に達した。ここで無条件に打ち切ると、
				 * 滞留がちょうど上限で終わっている場合まで truncated を送って
				 * しまう (満杯かどうかだけでは続きの有無が分からない)。
				 * 1 件だけ覗いて、本当に続きがあるときだけ送る
				 */
				if (getSince(roomId, cursor, 1).length > 0) {
					client.send('truncated', { from: cursor, sent });
				}
				break;
			}
		}
	}
	// 版を先に伝える。前と違えばブラウザ側が読み直す
	client.send('version', { version: VERSION, started_at: STARTED_AT, env: ENV_NAME });
	// 控えの状態。前の状態を画面が覚えているので、古くないときも送る
	const backup = backupWatch?.state();
	if (backup) client.send('backup', backup);
	client.send('presence', listPresence());
	broadcastPresence();

	// 経路の途中で切られないよう、無音が続いてもコメント行を送り続ける
	const keepAlive = setInterval(() => res.write(': keep-alive\n\n'), 25000);
	keepAlive.unref?.();

	req.on('close', () => {
		clearInterval(keepAlive);
		removeSseClient(client);
		if (connectorId) {
			removeConnection(connectorId);
			broadcastPresence();
		}
	});
}

/**
 * テスト用として立っているとき、アクセストークンを持たない相手を断る。
 *
 * 他プロジェクトがポートを見つけて繋いでくると、テスト中のデータに他人の発言が
 * 混ざる。本番では何も求めない (IS_TEST が false のときは素通り)ので、
 * 他プロジェクトの使い方は変わらない。
 *
 * /api/version だけは通す。繋ぐ前に「ここはテスト用だ」と知るための入口で、
 * ここを閉じると取り違えに気づけない。
 */
function isAllowed(url, req) {
	if (!IS_TEST) return true;
	if (url.pathname === '/api/version') return true;

	// SSE (EventSource)はヘッダを付けられないため、クエリも見る
	return (
		req.headers['x-aichat-access-token'] === TEST_ACCESS_TOKEN ||
		url.searchParams.get('access_token') === TEST_ACCESS_TOKEN
	);
}

export async function handleRequest(req, res) {
	const url = parseUrl(req);
	if (!url) {
		sendJson(res, 400, { error: 'URL を読めません' });
		return;
	}
	const path = url.pathname;

	const refused = checkBrowserRequest(req);
	if (refused) {
		sendJson(res, refused.status, { error: refused.error });
		return;
	}

	// 画面 (HTML・CSS・JS)はアクセストークンなしで返す。開いた先でアクセストークンを受け取る
	if (path.startsWith('/api/') && !isAllowed(url, req)) {
		sendJson(res, 403, { error: 'テスト用のサーバーです。アクセストークンがありません' });
		return;
	}

	try {
		if (req.method === 'POST') {
			if (path === '/api/join') return await handleJoin(req, res);
			if (path === '/api/say') return await handleSay(req, res);
			if (path === '/api/ack') return await handleAck(req, res);
			if (path === '/api/leave') return await handleLeave(req, res);
			if (path === '/api/backup-alert-shown') return await handleBackupAlertShown(req, res);
			// 落とす。うっかり叩かないよう /api/admin/ に分け、GET では受けない
			if (path === '/api/admin/exit') return await handleExit(req, res, url);
			if (path === '/api/admin/tokens') return await handleAdminTokens(req, res);
			// 片付けと戻しは GET では受けない。先読みや履歴からの再実行で起きては困る
			if (path === '/api/admin/archive') return await handleArchive(req, res);
			if (path === '/api/admin/restore') return await handleRestore(req, res);
			// 付け替えも同じ理由で GET では受けない
			if (path === '/api/admin/rename') return await handleRename(req, res);
		}
		if (req.method === 'GET') {
			if (path === '/api/poll') return await handlePoll(req, res, url);
			if (path === '/api/history') return handleHistory(res, url);
			if (path === '/api/cursor-status') return handleCursorStatus(res, url);
			if (path === '/api/dump') return handleDump(res);
			if (path === '/api/connectors') return handleConnectors(res);
			if (path === '/api/rooms') return handleRooms(res);
			if (path === '/api/version') return handleVersion(res);
			// 一覧と下見は読むだけなので GET でよい
			if (path === '/api/admin/archives') return handleArchives(res);
			if (path === '/api/admin/archive-preview') return await handleArchivePreview(req, res, url);
			if (path === '/api/admin/rename-preview') return handleRenamePreview(res, url);
			if (path === '/api/events') return handleEvents(req, res, url);
			if (!path.startsWith('/api/')) return await serveStatic(res, path);
		}
		sendJson(res, 404, { error: '該当するものがありません', path });
	} catch (err) {
		if (err instanceof BadRequest) {
			sendJson(res, 400, { error: err.message });
			return;
		}
		// CHECK 制約に引っかかった場合もここに来る。原因は入力にあることが多い
		if (String(err?.message ?? '').includes('CHECK constraint failed')) {
			log.warn(`入力が制約に合いません: ${err.message}`);
			sendJson(res, 400, { error: '入力が受け付けられません', detail: err.message });
			return;
		}
		log.error(`${req.method} ${path}: ${err?.stack ?? err}`);
		if (!res.headersSent) sendJson(res, 500, { error: '内部エラー' });
	}
}

// --- 起動 ---

/**
 * 待ち受けを開始する。
 * localhost は IPv6 と IPv4 の両方を指すため、IPv6 と IPv4 の 2 つで listen する。
 * 片方だけに bind すると、もう一方から来た接続が拒否される。
 */
export async function startServers(port = PORT, hosts = HOSTS) {
	const servers = await startListening(handleRequest, port, hosts);
	startSweeping();
	return servers;
}

/**
 * すでに待ち受けているサーバーの受け口を、通常の受け口にする。
 *
 * メンテナンス中は待ち受けだけを先に始めており、印が消えた時点でここへ来る。
 * 待ち受けを切らずに差し替えるので、ポートが空く瞬間がない。
 */
export function takeOver(servers) {
	setHandler(servers, handleRequest);
	startSweeping();
	return servers;
}

/**
 * 運用を再開したことを既定のルームに知らせる。
 *
 * 読んだ位置は保たれるので取りこぼしは無いが、**遅れたことは書かないと分からない**。
 * 止まっていた長さを添える。
 *
 * 印を待った起動のときだけ呼ぶ。素の restart (コードの入れ替え)でも流すと、
 * 開発中にルームが起動メッセージで埋まる。
 *
 * 名乗るのはこのプロジェクトのフォルダ名。本文は【メンテナンス】で始める。
 * いまは say で出しているため、セッションの発言と名前では区別できないため。
 */
export function announceResumed(since) {
	const minutes = since ? Math.max(1, Math.round((Date.now() - new Date(since).getTime()) / 60000)) : null;
	const howLong = minutes ? `約 ${minutes} 分止まっていました。` : '';
	const body = `【メンテナンス】運用を再開しました。${howLong}読んだ位置は保たれているので、取りこぼしはありません。`;

	try {
		touchConnector(SERVER_ID);
		const message = postSystemMessage(DEFAULT_ROOM, SERVER_ID, 'say', body);
		broadcastPresence();
		return message;
	} catch (err) {
		// 案内が出せなくても運用は続ける。落とす理由がない
		log.warn(`再開の案内を出せませんでした: ${err?.message ?? err}`);
		return null;
	}
}

/** オフラインへ落ちた人を定期的に見つける */
function startSweeping() {
	if (offlineTimer) return;
	sweepStartedAt = Date.now();
	offlineTimer = setInterval(() => sweepOffline(), OFFLINE_CHECK_MS);
	offlineTimer.unref?.();
	walTimer = setInterval(cleanWal, WAL_CLEAN_MS);
	walTimer.unref?.();
}

/** 日に 1 度、-wal を 0 に縮める (i261007-02)。失敗しても本処理は止めず、記録に残す */
const WAL_CLEAN_MS = 24 * 60 * 60 * 1000;
function cleanWal() {
	const r = truncateWal();
	if (r.ok) log.info('WAL を掃除しました');
	else log.error(`WAL の掃除に失敗しました (読み取りが開いたままの見込み): ${JSON.stringify(r)}`);
}

let offlineTimer = null;
let walTimer = null;

export function stopServers(servers) {
	if (offlineTimer) {
		clearInterval(offlineTimer);
		offlineTimer = null;
	}
	if (walTimer) {
		clearInterval(walTimer);
		walTimer = null;
	}
	backupWatch?.stop();
	releaseAll();
	return closeListening(servers);
}

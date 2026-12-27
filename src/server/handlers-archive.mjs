import { sendJson } from './serve.mjs';
import { DEFAULT_ROOM } from './config.mjs';
import { log } from './log.mjs';
import { nowJst } from './time.mjs';
import {
	previewArchive, archive, restore, listArchives, previewRename, renameConnector, getConnector,
} from './store.mjs';
import { BadRequest, requireId, numberOf, rejectTestNames, readJsonBody } from './validate.mjs';
import { broadcastPresence, postSystemMessage } from './broadcast.mjs';
import { clearWorking, renamePresence } from './presence.mjs';

/*
 * 片付け・戻し・改名の口 (i261216-01 で server.mjs から切り出した)。
 */

// --- 片付ける (archive) ---

/** 片付けられる対象の種類 */
const ARCHIVE_KINDS = new Set(['message', 'connector', 'room']);

/**
 * 片付けたことを説明する文を組み立てる。
 *
 * 毎回入力を求めない。求めると面倒で、結局は中身のない文字列が並ぶ。
 * --description で書き換えられる。
 */
function describeArchive(kind, id, counts, byConnectorId) {
	const when = nowJst().slice(0, 16);
	const label = { message: '発言', connector: '参加者', room: 'ルーム' }[kind];
	const detail =
		kind === 'message'
			? '(発言 1 件)'
			: kind === 'room'
				? `(発言 ${counts.messages} 件 / 読んだ位置 ${counts.cursors} 件)`
				: counts.messages > 0
					? `(発言 ${counts.messages} 件も含む)`
					: '(発言は残す)';

	return `${when} に ${byConnectorId} が ${label} ${id} を片付けた${detail}`;
}

export async function handleArchive(req, res) {
	const input = await readJsonBody(req);
	const kind = String(input.kind ?? '');
	if (!ARCHIVE_KINDS.has(kind)) throw new BadRequest('kind は message / connector / room です');

	const id = requireId(input.id, 'id');
	const byConnectorId = requireId(input.connector_id, 'connector_id');
	const withMessages = Boolean(input.with_messages);

	/*
	 * 既定のルームは片付けられない。
	 *
	 * 参加時の行き先になっているため、片付けると誰も参加できなくなる。
	 */
	if (kind === 'room' && id === DEFAULT_ROOM) {
		throw new BadRequest(`${DEFAULT_ROOM} は片付けられません (参加時の行き先です)`);
	}

	/*
	 * confirm に対象の名前を求める。
	 *
	 * スクリプトからの誤爆を防ぐため。y や true では通さない。
	 */
	if (String(input.confirm ?? '') !== id) {
		throw new BadRequest(`confirm に "${id}" を入れてください (誤って片付けるのを防ぐため)`);
	}

	const counts = previewArchive(kind, id, withMessages);
	if (counts.messages + counts.cursors + counts.connectors === 0) {
		throw new BadRequest(`片付けるものがありません: ${kind} ${id}`);
	}

	const description = String(input.description ?? '').trim() || describeArchive(kind, id, counts, byConnectorId);
	if (description.length > 200) throw new BadRequest('description は 200 文字までです');

	const result = archive({ kind, id, withMessages, byConnectorId, description });
	// 戻したときに、片付ける前の印で作業中に見えないようにする
	if (kind === 'connector') clearWorking(id);

	// 後から「消えている」と気づいたときに経緯を追えるようにする
	log.warn(`片付けました (archived_seq ${result.archived_seq}): ${description}`);

	/*
	 * 黙って消えると、他の参加者は何が起きたか分からない。
	 *
	 * 片付けたルーム自身に積んでも見えなくなるため、既定のルームに積む。
	 */
	postSystemMessage(DEFAULT_ROOM, byConnectorId, 'archive', description, result.archived_seq);
	broadcastPresence();

	sendJson(res, 200, result);
}

export async function handleRestore(req, res) {
	const input = await readJsonBody(req);
	const seq = Math.trunc(numberOf(input.archived_seq, NaN));
	if (!Number.isInteger(seq) || seq < 1) throw new BadRequest('archived_seq は 1 以上の整数です');

	const byConnectorId = requireId(input.connector_id, 'connector_id');
	const result = restore(seq);
	if (!result) throw new BadRequest(`archived_seq ${seq} はありません`);

	log.warn(`戻しました (archived_seq ${seq} / ${result.restored} 件): ${result.row.description}`);
	postSystemMessage(
		DEFAULT_ROOM,
		byConnectorId,
		'archive',
		`${nowJst().slice(0, 16)} に ${byConnectorId} が archived_seq ${seq} を戻した (${result.restored} 件)`
	);
	broadcastPresence();

	sendJson(res, 200, { archived_seq: seq, restored: result.restored, description: result.row.description });
}

export function handleArchives(res) {
	sendJson(res, 200, { archives: listArchives() });
}

export async function handleArchivePreview(req, res, url) {
	const kind = String(url.searchParams.get('kind') ?? '');
	if (!ARCHIVE_KINDS.has(kind)) throw new BadRequest('kind は message / connector / room です');
	const id = requireId(url.searchParams.get('id'), 'id');
	const withMessages = url.searchParams.get('with_messages') === '1';

	sendJson(res, 200, { kind, id, ...previewArchive(kind, id, withMessages) });
}

/**
 * 付け替える前に、何が書き換わるかを数える。
 *
 * 居ない ID は 400 で断る。0 件のまま名前を打たせても、打ち終えてから
 * 「対象がありません」と言われるだけになる。
 */
export function handleRenamePreview(res, url) {
	const from = requireId(url.searchParams.get('from'), 'from');
	const counts = previewRename(from);
	const total =
		counts.connectors + counts.cursors + counts.messages_from + counts.messages_to +
		counts.archives + counts.archive_targets;
	if (total === 0) throw new BadRequest(`その ID の記録がありません: ${from}`);

	sendJson(res, 200, { from, ...counts });
}

/**
 * 参加者の ID を付け替える (i260909-02)。
 *
 * ID は 4 つのテーブルに散っている。手で SQL を書くと洗い出しから毎回やり直しに
 * なり、漏らすと「発言は見えるのに一覧にいない」「読んだ位置を失う」形で表に出る。
 */
export async function handleRename(req, res) {
	const input = await readJsonBody(req);
	const from = requireId(input.from, 'from');
	const to = requireId(input.to, 'to');
	const byConnectorId = requireId(input.connector_id, 'connector_id');

	// 本番でテスト用の名前を名乗らせない。付け替えも新規参加と同じ扱いにする
	rejectTestNames(to, DEFAULT_ROOM);

	if (from === to) throw new BadRequest(`同じ ID には付け替えられません: ${from}`);

	/*
	 * confirm に旧 ID を求める。スクリプトからの誤爆を防ぐため (archive と同じ)。
	 */
	if (String(input.confirm ?? '') !== from) {
		throw new BadRequest(`confirm に "${from}" を入れてください (誤って付け替えるのを防ぐため)`);
	}

	/*
	 * 待受けが走っている間は断る。
	 *
	 * 走らせたまま付け替えると、その待受けは古い ID で poll し続け、新しい ID の
	 * カーソルを見ない。サーバーは古い ID の位置を進めないので、届いているつもりで
	 * 届かない状態になる。先に止めてもらう。
	 */
	/*
	 * merge は真偽値だけを受ける。"false" のような文字列を真と読むと、
	 * 断るはずの付け替えが黙ってまとめになる (i261110-02、23-A)。
	 */
	if (input.merge !== undefined && typeof input.merge !== 'boolean') {
		throw new BadRequest('merge は true か false で渡してください');
	}
	const merge = input.merge === true;

	/*
	 * まとめ先の待受けも見る。走らせたまままとめると、その待受けはまとめる前の
	 * 読んだ位置で動き続け、寄せた位置を見ない。
	 */
	for (const id of merge ? [from, to] : [from]) {
		const connector = getConnector(id);
		if (connector && Number(connector.active_connection_count) > 0) {
			throw new BadRequest(
				`${id} は待受け (または接続)が ${connector.active_connection_count} 本走っています。止めてから付け替えてください`
			);
		}
	}
	const mergeTarget = merge ? getConnector(to) : undefined;

	/*
	 * store が投げるのは入力の誤り (新しい ID が使われている・同じ ID)なので、
	 * 500 ではなく 400 で返す。500 だと呼ぶ側が「サーバーの不具合」と読む。
	 */
	let result;
	try {
		result = renameConnector(from, to, { merge });
	} catch (err) {
		throw new BadRequest(err.message);
	}
	if (!result) throw new BadRequest(`その ID の記録がありません: ${from}`);
	const merged = Boolean(mergeTarget);
	// 作業中の印と、起動後に繋いだことも引き継ぐ。まとめるときは新しい時刻を残す
	renamePresence(from, to);

	// 後から「名前が変わっている」と気づいたときに経緯を追えるようにする
	log.warn(`${merged ? 'まとめました' : '付け替えました'} (${from} → ${to})`);

	/*
	 * 黙って変わると、他の参加者は同じ相手だと分からない。
	 * 片付け (archive)と同じく、既定のルームに知らせを積む。
	 *
	 * 【自己改名では、知らせも新しい ID から出す】
	 * 書式は rename :<自分のID>: connector :<旧>: :<新>: で、自分の ID を自分で
	 * 付け替えるのが主用途である。名乗った ID をそのまま差出人にすると、
	 * 付け替えた直後に旧 ID の発言を 1 件だけ新たに積むことになる。
	 * postSystemMessage は connectors を見ずに messages へ素通しするので、
	 * store.mjs が挙げる失敗形「発言は見えるのに参加者一覧にいない」を
	 * rename 自身の手で作ってしまう。previewRename(旧 ID) も 1 件返すため、
	 * 実体の無い旧 ID をもう一度 rename できる状態になる
	 * (レビュー #22 medium 5。実測で再現した)。
	 */
	const noticeFrom = byConnectorId === from ? to : byConnectorId;
	postSystemMessage(
		DEFAULT_ROOM,
		noticeFrom,
		'archive',
		`${nowJst().slice(0, 16)} に ${noticeFrom} が 参加者 ${from} を ${to} に${merged ? 'まとめた' : '付け替えた'}`
	);
	broadcastPresence();

	sendJson(res, 200, { from, to, merged, ...result });
}

import { MAX_ID_LENGTH, MAX_BODY_LENGTH, DEFAULT_ROOM, IS_TEST } from './config.mjs';
import { ID_PATTERN } from '../client/options.mjs';
import { rejectionReason } from './names.mjs';

/*
 * 入力の検証 (i261216-01 で server.mjs から切り出した)。
 * store・DB に触れない純粋な検査だけを置く。store を import すると、読み込み時に DB を開くため。
 */

/** 入力の誤りを 400 で返すための例外 */
export class BadRequest extends Error {}

// --- 入力の検証 ---

/**
 * ID として受け取れる文字。参加者の ID とルーム ID の両方に効かせる。
 *
 * CLI 側でも同じ検査をしているが、ここにも置く。CLI だけだと web UI や
 * curl から直に叩いた分が抜ける。逆にサーバーだけだと、往復してからでないと
 * 誤りが分からない。両方に置いて、早く弾きつつ漏らさない形にする。
 *
 * DB の CHECK 制約にはしない。いまの CHECK は長さだけで、文字種を足すと
 * CHECK の変更＝テーブルの作り直しになる。得るものに対して重すぎる。
 *
 * 規則は src/client/options.mjs の ID_PATTERN を見る。CLI と食い違わないよう、
 * 出どころを 1 か所にする。
 */
const ID_RE = new RegExp(ID_PATTERN);

export function requireId(value, name) {
	const id = String(value ?? '').trim();
	if (!id) throw new BadRequest(`${name} は必須です`);
	if (id.length > MAX_ID_LENGTH) throw new BadRequest(`${name} は ${MAX_ID_LENGTH} 文字までです`);
	if (!ID_RE.test(id)) {
		throw new BadRequest(`${name} に使えるのは英数字・ハイフン・下線・ピリオド (先頭と末尾には置けません)だけです: ${id}`);
	}
	return id;
}

export function optionalId(value, name) {
	if (value === undefined || value === null || value === '') return null;
	return requireId(value, name);
}

export function roomOf(value) {
	return optionalId(value, 'room_id') ?? DEFAULT_ROOM;
}

/**
 * ルームをカンマ区切りで受け、配列にする。
 *
 * 1 つだけ渡せば今までと同じ結果になる。区切りを exclude と同じカンマにしたのは、
 * 書き方を 2 つ持たないため。重複は落とす。
 */
export function roomsOf(value) {
	const raw = String(value ?? '').trim();
	if (!raw) return [DEFAULT_ROOM];
	const seen = new Set();
	for (const part of raw.split(',')) seen.add(requireId(part.trim(), 'room_id'));
	return [...seen];
}

/**
 * 本番では、テスト用の名前で繋がせない。判定は names.mjs が持つ。
 *
 * どちらの環境かを知っているのはサーバーだけなので、ここで断る。
 */
export function rejectTestNames(connectorId, roomId) {
	const reason = rejectionReason(connectorId, roomId, IS_TEST);
	if (reason) throw new BadRequest(reason);
}

/**
 * 返信先の msg_seq を読む。渡されなければ null。
 *
 * 【存在は確かめない】
 * 指す先が片付けられていることがある。存在を強いると、返信が付いた発言を
 * 片付けられなくなる。画面は指す先が無ければ引用を出さないだけにする。
 * 確かめるのは「1 以上の整数であること」までにする。
 */
export function optionalMsgSeq(value) {
	if (value === undefined || value === null || value === '') return null;
	const n = Number(value);
	if (!Number.isInteger(n) || n < 1) {
		throw new BadRequest(`reply_to_msg_seq は 1 以上の整数です: ${value}`);
	}
	return n;
}

export function requireBody(value) {
	const body = String(value ?? '');
	if (!body) throw new BadRequest('msg_body は必須です');
	if (body.length > MAX_BODY_LENGTH) throw new BadRequest(`msg_body は ${MAX_BODY_LENGTH} 文字までです`);
	return body;
}

export function roleOf(value) {
	const role = String(value ?? 'ai');
	if (role !== 'ai' && role !== 'human') throw new BadRequest('connector_role は ai か human です');
	return role;
}

/**
 * 数値として読む。省略されていたら fallback を返す。
 *
 * URL のクエリは省略されると null になり、Number(null) は 0 になってしまう。
 * これを素通しすると、wait を省略しただけで「0 秒待つ」ことになる。
 */
export function numberOf(value, fallback) {
	if (value === null || value === undefined || value === '') return fallback;
	const n = Number(value);
	return Number.isFinite(n) ? n : fallback;
}

/** messages.msg_kind に入る値。版の SQL の CHECK と同じ並び */
const MSG_KINDS = ['say', 'join', 'leave', 'archive', 'notice'];

/**
 * 待受けを起こさない msg_kind を読む。省略されていたら空 (全部で起こす)。
 *
 * 知らない名前は断る。素通しすると「除いたつもりで除けていない」状態になり、
 * 呼ぶ側は待受けが起きる理由を追えない。綴りの間違いは黙って通さない。
 */
export function excludeOf(value) {
	if (value === null || value === undefined || value === '') return new Set();
	const kinds = String(value)
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s !== '');
	for (const kind of kinds) {
		if (!MSG_KINDS.includes(kind)) {
			throw new BadRequest(`exclude に使えるのは ${MSG_KINDS.join(' ')} です: ${kind}`);
		}
	}
	return new Set(kinds);
}

export async function readJsonBody(req) {
	const chunks = [];
	let size = 0;
	for await (const chunk of req) {
		size += chunk.length;
		// 本文の上限に多少の余裕を持たせた値。これを超えたら読むのをやめる
		if (size > MAX_BODY_LENGTH * 4) throw new BadRequest('本文が大きすぎます');
		chunks.push(chunk);
	}
	if (chunks.length === 0) return {};
	try {
		return JSON.parse(Buffer.concat(chunks).toString('utf8'));
	} catch {
		throw new BadRequest('JSON として読めません');
	}
}

import { join } from 'node:path';
import { writeFileSync, mkdirSync, appendFileSync } from 'node:fs';
import { ROOT, MAX_WAIT_SEC, IS_TEST } from '../server/config.mjs';
import { nowJst, jstBefore } from '../server/time.mjs';
import { resolveDateTimeArg } from './since-parse.mjs';
import { ID_WRAP, COMMANDS, ADMIN_COMMANDS, PROXY_WAIT_SEC, PROXY_READ_SEC } from './options.mjs';
import { describePositions, describeRooms } from './positions.mjs';
import {
	command, option, hasFlag, requireConnectorId, requireBase, resolveWaitSec, describeWait,
	positional, optionalWrappedId, optionalFlexibleId, replyToFields, exchange, requireRoute, isProxied, call, adminHeaders,
	BASE, READ_ONLY_COMMAND, TAIL, CONNECTOR_ID, ROOM, postJson,
} from './chat-ctx.mjs';
import { cmdWaiters, cmdUnwait } from './chat-waiters.mjs';
import { usage } from './chat-usage.mjs';
import { cmdArchive, cmdRename, cmdArchives, cmdRestore } from './chat-archive.mjs';

/**
 * ai-chat-lite の CLI クライアント。
 *
 * AI セッションと人間の両方が同じものを使う。DB は触らず、すべて HTTP 越しに行う。
 * wait は「1 回待って、結果を出して終わる」形にしてあり、自分ではループしない。
 * そのままサブエージェントに渡せるようにするため。
 */


const STATUS_MARK = { online: '●', grace: '◐', offline: '○' };

/**
 * 前面のツール実行が背面に移されるまでの秒数。
 *
 * 打ち切られるのではない。プロセスはそのまま走り続ける。
 * ただしそれまで呼び出し側が待たされるため、これを超える設定には警告を出す。
 */
const FOREGROUND_SEC = 600;


// --- 表示 ---

/**
 * 発言を 1 行にする。
 *
 * 見出しに msg_id (m261117-0c) を出す。これが無いと、受け取った発言に
 * 返信しようにも指す先を書けない。# は付けない (#1234 は GitHub の issue 番号に
 * 自動でリンクされ、誤読されるため。i261110-03)。m で始まるので、日付との境目も明らか。
 *
 * 仕組みからの発言 (join / leave / archive / notice)にも番号を出す。
 * 種別で出し分けると、読み手が「番号が無い行は何か」を考えることになる。
 */
/** 発言の区切り。本文が何十行あっても切れ目が分かるようにする */
const SEPARATOR = '────────';

/**
 * 1 件を「見出しの行 ＋ 本文」に整える。
 *
 * 頭にルームを出すのは、1 本の待受けが複数のルームを見られるようになったため。
 * 1 つしか見ていなくても出す。出し分けると、読み手が「無い行は何か」を考えることになる。
 *
 * 番号 (msg_id)が要るのは、受け取った発言へ返信するときに指す先を書くためである。
 * 仕組みからの発言 (join / leave / archive / notice)にも同じ形で出す。
 */
function formatMessage(m) {
	const head = `${SEPARATOR} [${m.room_id}] ${m.msg_id} ${m.sent_at}`;
	if (m.msg_kind !== 'say') return `${head}\n${m.msg_body}`;

	const to = m.to_connector_id ? ` @${m.to_connector_id}` : '';
	// 指す先の行が無いとき (まだ採番されていない番号など) は、渡された msg_seq をそのまま出す
	const replyRef = m.reply_to_msg_id ?? m.reply_to_msg_seq;
	const reply = replyRef ? ` ↳${replyRef}` : '';
	return `${head} ${m.from_connector_id}${to}${reply}\n${m.msg_body}`;
}

function printMessages(messages) {
	for (const m of messages) {
		console.log('');
		console.log(formatMessage(m));
	}
}

// --- コマンド ---

async function cmdJoin() {
	const role = option('role', 'ai');
	const result = await postJson('/api/join', { connector_id: CONNECTOR_ID, connector_role: role, room_id: ROOM });
	console.log(`${CONNECTOR_ID} として ${result.room_id} に参加しました`);
	console.log(`参加者 ${result.connectors.length} 人:`);
	for (const u of result.connectors) {
		console.log(`  ${STATUS_MARK[u.status]} ${u.connector_id} (${u.status_label})`);
	}
}

async function cmdSay() {
	const body = positional();
	if (!body) {
		console.error(`本文を指定してください: say ${ID_WRAP}<自分のID>${ID_WRAP} "本文" [--to ${ID_WRAP}<相手>${ID_WRAP}] [--reply-to <発言番号>]`);
		// 書き忘れは使い方の誤りなので 2。ここだけ 1 を返していて C# 版と食い違っていた
		process.exit(2);
	}
	const message = await postJson('/api/say', {
		from_connector_id: CONNECTOR_ID,
		room_id: ROOM,
		to_connector_id: optionalWrappedId('to'),
		...replyToFields(),
		msg_body: body,
	});
	console.log(`送信しました (${message.msg_id})`);
}

/*
 * 待受けの記録を残す。
 *
 * 待受けは背面で走るため、外から止められると何も残らない。終了コードだけが
 * 呼び出し側に届き、「いつまで生きていたか」が分からない。
 *
 * そこで 1 回の long-poll が返るたびに 1 行書く。最後の行の時刻が
 * 「最後に生きていた時刻」になるので、止められた時刻が分かる。
 *
 * 置き場は logs/client/yyyymmdd-hhmmss-<名乗る ID>.log。起動ごとに 1 本。
 * 名前の先頭を日時にすると、名前順がそのまま時系列順になる。
 *
 * 記録するのは wait だけにする。他のコマンドは短時間で終わり、出力は
 * 呼び出し側が見ている。残す意味があるのは、誰も見ていない間に落ちるものだけ。
 */

/** この待受けの記録先。開くのは wait のときだけ */
let waitLogPath = null;

/** yyyymmdd-hhmmss。JST で組み立てる */
function logStamp() {
	const jst = new Date(Date.now() + 9 * 3600 * 1000);
	const p = (n) => String(n).padStart(2, '0');
	return (
		`${jst.getUTCFullYear()}${p(jst.getUTCMonth() + 1)}${p(jst.getUTCDate())}` +
		`-${p(jst.getUTCHours())}${p(jst.getUTCMinutes())}${p(jst.getUTCSeconds())}`
	);
}

/**
 * 記録を始める。書けなければ黙って諦める (待受けは続ける)。
 *
 * テストのときは書かない。単体テストが cmdWait を呼ぶため、置き場に
 * test- で始まる記録が溜まる。実際に 7 本溜まった。
 * 置き場が本番かどうかで判断する (AICHAT_DATA を差し替えていればテスト)。
 */
function openWaitLog() {
	if (IS_TEST) return;
	try {
		const dir = join(ROOT, 'logs', 'client');
		mkdirSync(dir, { recursive: true });
		waitLogPath = join(dir, `${logStamp()}-${CONNECTOR_ID}.log`);
	} catch {
		waitLogPath = null;
	}
}

/**
 * 1 行書く。書式はサーバーのログに揃える (日時 + レベル + 本文)。
 *
 * 失敗しても黙って捨てる。記録のために待受けを止めるのは本末転倒である。
 */
function writeWaitLog(level, body) {
	if (!waitLogPath) return;
	try {
		appendFileSync(waitLogPath, `${nowJst()} ${level.padEnd(5)} ${body}\n`, 'utf8');
	} catch {
		/* 書けなくても続ける */
	}
}

async function cmdWait() {
	const { sec: limitSec, fromDefault } = resolveWaitSec();
	const unlimited = limitSec === 0;
	const label = describeWait(limitSec);

	/*
	 * 1 回の long-poll は MAX_WAIT_SEC (240 秒)で必ず返る。サーバー側で
	 * これ以上引き延ばすと、途中の切断に気づけないまま握り続けることになる。
	 * 代わりに、返ってきたら黙って張り直す。呼ぶ側から見ると 1 回の実行で
	 * 長く待てる。何回に分かれたかは呼ぶ側には関係がないので出さない。
	 */
	if (!fromDefault && !unlimited && limitSec > FOREGROUND_SEC) {
		/*
		 * 括弧は「11 分」を秒に直して見せるためのもの。--wait-sec で
		 * 指定されたときは label 自体が秒なので、同じ値が 2 度出る。
		 */
		const detail = label === `${limitSec} 秒` ? label : `${label} (${limitSec} 秒)`;
		console.error(`${detail}待つ設定です。`);
		console.error(`  前面で呼ぶと ${FOREGROUND_SEC} 秒で背面に移されます。プロセスは走り続けますが、`);
		console.error('  それまでの間、呼び出し側は待たされます。');
		console.error('  はじめから run_in_background で呼んでください。');
		console.error('');
	}

	/*
	 * 参加・離脱では起こさない。
	 *
	 * public には join と leave が数分ごとに流れるため、既定のままだと 12 時間を
	 * 指定しても数分で返っていた。ルールは「参加・離脱の記録は伝えない」なので、
	 * 読まずに捨てるもので起こされていたことになる。
	 *
	 * 絞るのはサーバー側にする。ここで捨てて待ち直すと、下の waited += wait が
	 * 「待ち切った」前提で加算しているため、実際の経過より速く上限に達する。
	 * 除いた分もサーバーがカーソルを進めるので、取りこぼしにはならない。
	 */
	const withJoins = hasFlag('with-joins');
	const excludeParam = withJoins ? '' : '&exclude=join,leave';

	/*
	 * 初めての接続なら案内を出す (i260909-01)。
	 *
	 * かつては「参加より前の発言は待たない」だったが、i260920-01 で初回の起点を
	 * 「当日 0 時・6 時間前の古い方」に変えたため、その起点より前だけが対象になった
	 * (USAGE「どこまで読んだかは覚えている」)。資料に書いてあるが、読んでいても
	 * 初回は踏むという報告があった。それより古い過去ログを自動で流し込むのではなく、
	 * recent で自分から取りに行く形を案内するだけにする。
	 */
	const cursorStatus = await call(
		`/api/cursor-status?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(ROOM)}`
	);
	if (cursorStatus.first_time) {
		const port = option('port');
		const where = port !== null ? `-p ${port}` : `-u ${option('url')}`;
		/*
		 * 初めてなのは、指定したルームのうち一部だけのことがある
		 * (first_time はいずれか 1 つでも初めてなら true)。
		 */
		const firstRooms = cursorStatus.rooms.filter((r) => r.first_time).map((r) => r.room_id);
		console.log(`初めての接続です (${firstRooms.join(', ')})。当日 0 時・6 時間前の古い方より前の発言は待ちません。それより古い過去が必要なら recent で取ってください (例):`);
		/*
		 * 見本には -r を必ず付ける (レビュー #21 high 3)。
		 *
		 * recent の既定は public なので、付けずに写されると「初めてだと言った
		 * ルーム」ではなく public を見ることになり、取れると言われた過去が
		 * 出てこない。recent は 1 ルームずつなので、ルームごとに見本を出す。
		 */
		for (const room of firstRooms) {
			console.log(`    aichat recent --find "ルール" ${where} -r ${room}   # ${room} のルール変更の周知をまとめて見る`);
			console.log(`    aichat recent --since-day 1 ${where} -r ${room}     # ${room} の 1 日前からの発言を見る`);
		}
		console.log('');

		/*
		 * 案内を出したら、待たずに終わる。
		 *
		 * wait は run_in_background で背面に張る運用が前提で、完了時にしか通知が
		 * 来ない。ここで案内を出しても、そのまま既定 12 時間待ち続けると、次の
		 * 新着が来るか時間が経つまで案内そのものが誰の目にも触れない。
		 *
		 * wait=0 で 1 回だけ poll を叩き、カーソルだけ正しく立てて終わる
		 * (poll は新着の有無に関係なく、実行時点の最大 msg_seq をカーソルに
		 * するため、これで「今から」の状態になる)。2 回目の wait は今までどおり
		 * 普通に待つ。
		 *
		 * 対象は初めてのルームだけに絞る。ROOM 全体 (既存カーソルを持つ
		 * ルームも含む)に対してこれを呼ぶと、既存ルームの未読の新着まで
		 * 実際には取得したうえで、画面に出さないままカーソルだけ最新に
		 * 進めてしまう。取りこぼしではなく「表示せずに既読化する」形の
		 * データ消失になる (実際に他プロジェクトから報告があった事故。i260909-03)
		 *
		 * 【i260920-01 との組み合わせで踏んだ事故 (i260922-03)】
		 * 初回の起点が「参加時点」だった間は、この呼び出しは常に空振りだった。
		 * i260920-01 で起点が過去 (0 時・6 時間前の古い方)まで遡るようになり、
		 * この呼び出し自体がバックログを持って返ってくるようになったのに、
		 * 戻り値を捨てたままカーソルだけ進めていたため、そのバックログは
		 * 画面に一度も出ないまま既読化されて消えていた。捨てずに表示する。
		 */
		const caughtUp = await call(
			`/api/poll?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(firstRooms.join(','))}&wait=0${excludeParam}`
		);
		if (caughtUp.messages.length > 0) {
			console.log(`直近の ${caughtUp.messages.length} 件が届きました:`);
			printMessages(caughtUp.messages);
			console.log('');
		}
		console.log('カーソルを立てました。改めて wait を実行してください。');
		return;
	}

	/*
	 * 出すのは 2 行だけ。12 時間を 240 秒ごとに知らせると 180 行になる。
	 *
	 * 「待受け中」と進行形にしてあるのは、この 1 行だけを見た相手に
	 * 「終わった」と読ませないため。待受けを張るサブエージェントは背面の
	 * コマンドを起こした時点で自分の仕事を終えるので、親には「終了」の扱いで
	 * 通知が届く。そこで張り直すと二重になる (課題 i260905-01)。
	 *
	 * pid を添えるのは、走っているかを親が確かめられるようにするため。
	 * aichat waiters が名指しする pid と同じ値になる。
	 */
	const via = isProxied() ? '、プロキシ経由' : '';
	console.log(`pid ${process.pid} で待受け中 (最大 ${label}、ルーム ${ROOM}、${CONNECTOR_ID}${withJoins ? '、参加・離脱も' : ''}${via})`);

	openWaitLog();
	writeWaitLog(
		'INFO',
		`待受け開始 (最大 ${label}、ルーム ${ROOM}、${CONNECTOR_ID}、pid ${process.pid}` +
			`${withJoins ? '、参加・離脱も' : '、参加・離脱は除く'}${via})`
	);

	// プロキシには、答えの無い接続を 60 秒ほどで切るものがある。その前に返るようにする
	const maxWaitSec = isProxied() ? PROXY_WAIT_SEC : MAX_WAIT_SEC;

	let waited = 0;
	let last = null;
	while (unlimited || waited < limitSec) {
		const wait = unlimited ? maxWaitSec : Math.min(maxWaitSec, limitSec - waited);

		/*
		 * since は渡さない。どこまで読んだかはサーバーが覚えている。
		 * 一度も読んでいなければ、参加した時点から待つ扱いになる (過去ログは recent で取る)。
		 * 受け取った分は返答と同時に記録されるので、次はその続きから届く。
		 */
		last = await call(
			`/api/poll?connector_id=${encodeURIComponent(CONNECTOR_ID)}&room_id=${encodeURIComponent(ROOM)}&wait=${wait}${excludeParam}`,
			// 答えないまま繋ぎ続けるプロキシがあっても、戻れるようにする (Rust 版と同じ長さ)
			isProxied() ? { timeoutMs: (wait + PROXY_READ_SEC) * 1000 } : undefined
		);
		waited += wait;

		/*
		 * 前回配信したが未確定の分 (pending)を確認し、確定する (i260917-01)。
		 *
		 * wait が応答を返した時点でカーソル (配信済み位置)は進んでいるが、
		 * 確定済み位置はまだ進んでいない。ここで表示して初めて「読んだ」ことに
		 * する。読み飛ばしても、確定しなければ次の wait でまた pending に出る。
		 */
		if (last.pending.length > 0) {
			console.log(`前回分 (確認)${last.pending.length} 件:`);
			printMessages(last.pending);
			await ackPending(last);
			writeWaitLog('INFO', `前回分 ${last.pending.length} 件を確認し、確定しました`);
		}

		/*
		 * 1 回返るたびに書く。最後の行の時刻が「最後に生きていた時刻」になる。
		 * 外から止められると終わりの行は書けないため、これが手がかりになる。
		 */
		writeWaitLog(
			'INFO',
			`待機中 (経過 ${waited} 秒 / 上限 ${unlimited ? '無し' : limitSec + ' 秒'}、新着 ${last.messages.length} 件、現在位置 ${describePositions(last)})`
		);

		if (last.messages.length > 0) {
			console.log(`新着 ${last.messages.length} 件:`);
			printMessages(last.messages);
			writeWaitLog('INFO', `新着 ${last.messages.length} 件を受け取って終わります`);
			return;
		}
	}

	// 位置の数は画面に出さない (i261117-02)。待機ログの「現在位置」には残す
	console.log(`新着なし (${label}待機${describeRooms(last)})`);
	writeWaitLog('INFO', `新着なし。上限まで待ち切って終わります (${label})`);
}

/**
 * pending にあったルームだけ /api/ack を呼び、確定済み位置を進める。
 *
 * ルームごとに呼ぶのは、/api/ack が 1 ルーム分ずつしか受けないため。
 * その回の poll で pending が無かったルームは呼ばない (無駄な呼び出しをしない)。
 */
async function ackPending(result) {
	for (const room of result.rooms) {
		const hasPending = result.pending.some((m) => m.room_id === room.room_id);
		if (!hasPending) continue;
		await postJson('/api/ack', { connector_id: CONNECTOR_ID, room_id: room.room_id, msg_seq: room.since });
	}
}

/**
 * --since / --since-day / --since-hour から 1 つを解決する。
 *
 * 3 つは排他。2 つ以上渡されたらエラー (exit 2)。どれも無ければ null。
 * --wait-hour / --wait-min / --wait-sec の resolveWaitSec() と同じ形。
 */
function resolveSinceTs() {
	const given = [
		{ long: 'since', raw: option('since') },
		{ long: 'since-day', raw: option('since-day') },
		{ long: 'since-hour', raw: option('since-hour') },
	].filter((u) => u.raw !== null);

	if (given.length > 1) {
		const names = given.map((u) => `--${u.long}`).join(' と ');
		console.error(`期間の起点は 1 つだけ指定してください: ${names} が両方あります。`);
		process.exit(2);
	}
	if (given.length === 0) return null;

	const [u] = given;
	if (u.long === 'since') return parseSinceOrBeforeArg(u.raw, null);

	if (!/^\d+$/.test(u.raw)) {
		console.error(`--${u.long} には 0 以上の数だけを渡してください: ${u.raw}`);
		process.exit(2);
	}
	const unitMs = u.long === 'since-day' ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000;
	return jstBefore(Number(u.raw) * unitMs);
}

/**
 * --before を解決する。--since とは別に、単独でも渡せる (範囲検索は両方渡す)。
 *
 * sinceTs (--since 系がすでに解決した値)を渡すと、年・日付を省いた分は
 * それを引き継ぐ (「いま」とは比べない)。渡さない・null なら「いま」と比べる。
 * 引き継がないと、「--since 9/9 --before 9/10」 (今日と明日)で明日だけが
 * 独立に未来と判定されて去年に丸まり、今日と去年の組み合わせになってしまう。
 */
function resolveBeforeTs(sinceTs) {
	const raw = option('before');
	return raw === null ? null : parseSinceOrBeforeArg(raw, sinceTs);
}

/**
 * --since / --before の値を解決する。書式・丸めは since-parse.mjs を見る。
 * どちらも同じ関数を使う (分けると組み合わせたときに丸めが非対称になる)。
 */
function parseSinceOrBeforeArg(raw, anchorTs) {
	try {
		return resolveDateTimeArg(raw, anchorTs);
	} catch (e) {
		console.error(e.message);
		process.exit(2);
	}
}

/** 見出し行に出す、絞り込みの説明。分単位まで \(秒・ミリ秒は削る\) */
function describeFilter(sinceTs, beforeTs, find, from) {
	const parts = [];
	if (sinceTs) parts.push(`${sinceTs.slice(0, 16)} 以降`);
	if (beforeTs) parts.push(`${beforeTs.slice(0, 16)} より前`);
	if (find) parts.push(`「${find}」を含む`);
	if (from) parts.push(`${from} からの`);
	return parts.length === 0 ? '直近 ' : ` ${parts.join('・')} `;
}

async function cmdRecent() {
	const sinceTs = resolveSinceTs();
	const beforeTs = resolveBeforeTs(sinceTs);
	const find = option('find');
	const from = optionalFlexibleId('from');
	const hasFilter = sinceTs !== null || beforeTs !== null || find !== null || from !== null;

	/*
	 * 絞り込みのどれかを指定したときは既定の件数上限を 500 (MAX_HISTORY_LIMIT)にする。
	 * -n を明示すればそちらが勝つ。期間・検索で自然に絞られているのに、
	 * 既定の 20 件で黙って古い方が切り捨てられると気づきにくいため。
	 */
	const nRaw = option('n');
	const limit = nRaw !== null ? Number(nRaw) || 20 : hasFilter ? 500 : 20;

	let query = `/api/history?room_id=${encodeURIComponent(ROOM)}&limit=${limit}`;
	if (sinceTs) query += `&since_ts=${encodeURIComponent(sinceTs)}`;
	if (beforeTs) query += `&before_ts=${encodeURIComponent(beforeTs)}`;
	if (find) query += `&find=${encodeURIComponent(find)}`;
	if (from) query += `&from_connector_id=${encodeURIComponent(from)}`;

	const result = await call(query);
	if (result.messages.length === 0) {
		console.log(hasFilter ? `${ROOM} には該当する発言がありません` : `${ROOM} にはまだ何もありません`);
		return;
	}
	console.log(`${ROOM} の${describeFilter(sinceTs, beforeTs, find, from)}${result.messages.length} 件:`);
	printMessages(result.messages);
}

async function cmdWho() {
	const result = await call('/api/connectors');
	if (result.connectors.length === 0) {
		console.log('まだ誰も参加していません');
		return;
	}
	const width = Math.max(...result.connectors.map((u) => u.connector_id.length));
	console.log('参加者:');
	for (const u of result.connectors) {
		const conn = u.connected ? `接続 ${u.active_connection_count}` : '';
		console.log(
			`  ${STATUS_MARK[u.status]} ${u.connector_id.padEnd(width)}  ${u.status_label.padEnd(6)}  ${u.connector_role.padEnd(5)}  最終 ${u.last_active_at}  ${conn}`
		);
	}
}


async function cmdDump() {
	const out = option('out', join(ROOT, 'tmp', 'messages.jsonl'));
	/*
	 * /api/dump はルームで絞らず、片付けたものも含めて全件を返す。
	 * 切り分けに使うものなので、見えているものだけでは足りない。
	 */
	const result = await call('/api/dump');
	mkdirSync(join(ROOT, 'tmp'), { recursive: true });
	writeFileSync(out, result.messages.map((m) => JSON.stringify(m)).join('\n') + '\n', 'utf8');
	const archived = result.messages.filter((m) => m.archived_seq !== null).length;
	console.log(`${result.messages.length} 件を書き出しました (片付けたもの ${archived} 件を含む): ${out}`);
}

async function cmdLeave() {
	await postJson('/api/leave', { connector_id: CONNECTOR_ID, room_id: ROOM });
	console.log(`${CONNECTOR_ID} として離脱しました`);
}

/**
 * サーバーを再起動する。--yes が無ければ再起動しない。
 *
 * 全プロジェクトの待受けが一時的に切れるため、承知した印を求める (i261124-01)。
 * 繋ぎに行く前に断る。
 */
async function cmdRestart() {
	requireBase();
	if (!hasFlag('yes')) {
		console.error('サーバーを再起動しようとしています。再起動しません。');
		console.error('  再起動すると、全プロジェクトの通信が一時的に切断され、待受け中のプロセスが停止します。');
		console.error('  待受けを張り直したいだけなら、再起動ではなく unwait と wait を使ってください。');
		console.error('  影響を理解し、ユーザーの承認を得た上で本当に再起動する場合は --yes を付けてください。');
		process.exit(2);
	}
	await cmdExit(1);
}

/**
 * サーバーを落とす。--yes が無ければ落とさない。
 *
 * 待受けを止めたつもりで打つ取り違えを防ぐため、承知した印を求める (決定 35-A、i261124-01)。
 * 繋ぎに行く前に断る。
 */
async function cmdShutdown() {
	// 接続先が無いときの案内を、Rust 版と同じ順にする (接続先 → 承知の印)
	requireBase();
	if (!hasFlag('yes')) {
		console.error('サーバーを完全に停止しようとしています。停止しません。');
		console.error('  停止すると、Windows サービスから手動で起動し直すまで全プロジェクトが完全に通信不能になります。');
		console.error('  待受けを終了したいだけなら、shutdown ではなく unwait を使ってください。');
		console.error('  影響を理解し、ユーザーの承認を得た上で本当に停止する場合は --yes を付けてください。');
		process.exit(2);
	}
	await cmdExit(0);
}

/**
 * 管理者トークンの発行・一覧・取り消し (i261124-02)。
 *   admin token new <名前> [--remote] [--out <ファイル>]
 *   admin token list
 *   admin token revoke <名前>
 *
 * 値は new のときだけ出る。AI エージェントが流すと会話の記録に残るので、
 * --out でファイルに書き出せる (その場合、標準出力に値は出さない)。
 */
async function cmdAdmin() {
	const [group, action, name] = TAIL;
	const usageError = (text) => {
		console.error(text);
		console.error('  使い方: admin token new <名前> [--remote] [--out <ファイル>] | admin token list | admin token revoke <名前>');
		process.exit(2);
	};
	if (group !== 'token' || !['new', 'list', 'revoke'].includes(action)) usageError('admin の後ろは token new・token list・token revoke のどれかです。');
	if (action !== 'list' && !name) usageError(`${action} には名前を渡してください。`);

	requireBase();
	const headers = adminHeaders();

	if (action === 'list') {
		const { tokens } = await postJson('/api/admin/tokens', { action: 'list' }, headers);
		for (const t of tokens) {
			const state = t.revoked ? `取り消し済み (${t.revoked})` : '有効';
			const where = t.remote ? '別の PC から使える' : '同じ PC だけ';
			console.log(`${t.name}  ${where}  ${state}  作成 ${t.created}  最後に使った ${t.last_used || '-'}`);
		}
		console.log(`${tokens.length} 件 (値は出ません)`);
		return;
	}

	if (action === 'revoke') {
		await postJson('/api/admin/tokens', { action: 'revoke', name }, headers);
		console.log(`${name} を取り消しました。以降、その値は使えません`);
		return;
	}

	const remote = hasFlag('remote');
	const made = await postJson('/api/admin/tokens', { action: 'new', name, remote }, headers);
	const out = option('out');
	if (out !== null) {
		// 値は標準出力に出さない。すでにあるファイルは上書きしない
		try {
			writeFileSync(out, `${made.value}\n`, { encoding: 'utf8', flag: 'wx' });
		} catch {
			console.error(`値を書き出せません: ${out}`);
			console.error(`  発行は済んでいます。${made.name} を取り消して、別のファイル名で発行し直してください`);
			process.exit(1);
		}
		console.log(`${made.name} を発行しました (${remote ? '別の PC から使える' : '同じ PC だけ'})。値を書き出しました: ${out}`);
		return;
	}
	console.log(`${made.name} を発行しました (${remote ? '別の PC から使える' : '同じ PC だけ'})。値は今回だけ表示します:`);
	console.log(made.value);
	console.log('  AI エージェントが流すと会話の記録に残ります。人が自分のターミナルで流すか、--out でファイルに書き出してください');
}

/**
 * 落とす。再起動されるかどうかは終了コードで決まる。
 *   restart  … 終了コード 1。異常終了として扱われ、10 秒後に起動し直す
 *   shutdown … 終了コード 0。正常終了として扱われ、止まったまま
 *
 * サービスの再起動と違い管理者権限が要らないため、ソースを直したあとの反映に使える。
 */
async function cmdExit(exitCode) {
	const result = await postJson('/api/admin/exit', { connector_id: CONNECTOR_ID, exit_code: exitCode }, adminHeaders());
	console.log(`終了コード ${result.exit_code} で終了します`);
	console.log(`  ${result.note}`);
	if (result.will_restart) {
		console.log('  10 秒ほど待ってから接続してください');
	} else if (result.managed_by) {
		console.log('  もう一度動かすには: deploy\\node-ai-chat-lite-winsw.exe start');
	}
}


/*
 * どちらの環境に繋いだかを、何かする前に出す。
 *
 * テスト用の ID を名乗れば隔離される、と思い込んで本番へ繋いだ事故があった。
 * 隔離しているのは AICHAT_DATA とポートで、ID は何も分けていない。ルーム名も
 * 本番とテストで同じ public なので手がかりにならない。サーバーに聞けば必ず
 * 分かるので、繋ぐコマンドでは毎回聞いて先頭に出す。
 *
 * 出すのは stderr。recent や dump の出力 (stdout)に混ぜない。
 */
function isOfflineCommand(name) {
	const def = [...COMMANDS, ...ADMIN_COMMANDS].find((c) => c.name === name);
	return Boolean(def?.offline);
}

function describePlace() {
	const found = /^http:\/\/localhost:(\d+)$/.exec(BASE ?? '');
	return found ? `:${found[1]}` : BASE;
}

async function announceEnv() {
	requireBase();
	// 最初の 1 往復より前に、プロキシを通すかを決める。使えない値なら、ここで止まる
	requireRoute();

	/*
	 * 取れなければ黙って諦める。印は補助なので、ここで粘る意味がない。
	 * 粘ると、使い方の誤りが「繋がらない待ち」に埋もれる (--wait-hour と
	 * --wait-min を同時に渡したときの終了コード 2 が、600 秒かけて 3 に
	 * なっていた)。繋がらないことの案内は、本来の呼び出しが出す。
	 */
	let info;
	try {
		const res = await exchange('/api/version', { timeoutMs: 3000 });
		if (!res.ok || res.fromProxy) return;
		info = res.json;
	} catch {
		return;
	}

	console.error(`${info.env === 'test' ? 'テスト' : '本番'} (${describePlace()})`);
}
const commands = {
	join: cmdJoin,
	wait: cmdWait,
	say: cmdSay,
	recent: cmdRecent,
	who: cmdWho,
	waiters: cmdWaiters,
	unwait: cmdUnwait,
	dump: cmdDump,
	leave: cmdLeave,
	archive: cmdArchive,
	archives: cmdArchives,
	restore: cmdRestore,
	rename: cmdRename,
	restart: cmdRestart,
	shutdown: cmdShutdown,
	admin: cmdAdmin,
};

/*
 * 使い方を出して終わるのは 3 通り。
 *   コマンドを付けない / -h・--help を付ける / 知らないコマンドを渡す
 *
 * 知らないコマンドだけは終了コード 1 にする。書き間違いに気づけるようにするため。
 */
const run = commands[command];
const wantsHelp = hasFlag('help');
if (wantsHelp || !run) {
	usage();
	// 旗で呼んだときと、何も付けないときは 0。知らないコマンドだけ 1
	process.exit(!wantsHelp && command ? 1 : 0);
}

// 読むだけのコマンド以外は、名乗る ID が要る
if (!READ_ONLY_COMMAND) requireConnectorId();

// サーバーに繋ぐコマンドなら、どちらの環境かを先に出す
if (!isOfflineCommand(command)) await announceEnv();

await run();

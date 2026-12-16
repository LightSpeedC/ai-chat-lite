import { DEFAULT_ROOM } from '../server/config.mjs';
import { ID_WRAP } from './options.mjs';
import { command, option, hasFlag, unwrapId, requireConnectorId, positional, parseMsgRef, call, width, TAIL, CONNECTOR_ID, postJson } from './chat-ctx.mjs';

/*
 * 片付け・改名・戻しのコマンド (i261216-01 で chat.mjs から切り出した)。
 */
// --- 片付ける (archive) ---

/** 何件片付くかを先に出す。件数が思っていたより多ければ、そこで気づける */
export function printPreview(kind, id, counts) {
	const label = { message: '発言', connector: '参加者', room: 'ルーム' }[kind];
	console.log(`${label} ${id} を片付けると、次が見えなくなります。`);
	if (counts.messages > 0) {
		const span = counts.first && counts.last ? `(${counts.first.slice(5, 16)} 〜 ${counts.last.slice(5, 16)})` : '';
		console.log(`  発言       ${String(counts.messages).padStart(4)} 件${span}`);
	}
	if (counts.cursors > 0) console.log(`  読んだ位置 ${String(counts.cursors).padStart(4)} 件`);
	if (counts.connectors > 0) console.log(`  参加者     ${String(counts.connectors).padStart(4)} 件`);
	console.log('archives に記録され、restore で戻せます。');
}

/**
 * 標準入力から 1 行読む。
 *
 * y では通さず、対象の名前を打たせる。勢いで確定させないため。
 * 前面で人が打つとき用。パイプで渡されていれば、その 1 行を使う。
 *
 * 【EOF を必ず拾う】
 * 背面 (run_in_background)で起こすと標準入力が閉じていて、data が 1 度も来ない。
 * end を見ていないと Promise が解けず、bun は待ち続け、node は
 * 「Detected unsettled top-level await」を出して終了コード 13 で落ちた。
 * 実際に本番でシェルが 10 時間以上残った (課題 i260913-02)。
 *
 * 閉じていたら、そこまでに来ている分を返す。空なら確認に一致しないので中止になる。
 * Rust 版 (src/cli-rs)は EOF で中止 ・ 終了コード 1 になる。そこへ揃える。
 *
 * 【空行と EOF を分ける】
 * どちらも「答えが空」だが、読み手にとっては別の話である。空行は打ち間違い、
 * EOF は入力が来ていない。案内を出し分けるため、どちらだったかを返す。
 *
 * @returns {Promise<{ text: string, eof: boolean }>}
 */
export function readLine(prompt) {
	process.stdout.write(prompt);
	return new Promise((resolve) => {
		let buf = '';
		process.stdin.setEncoding('utf8');
		const finish = (value) => {
			process.stdin.off('data', onData);
			process.stdin.off('end', onEnd);
			process.stdin.pause();
			resolve(value);
		};
		const onData = (chunk) => {
			buf += chunk;
			const nl = buf.indexOf('\n');
			if (nl < 0) return;
			finish({ text: buf.slice(0, nl).trim(), eof: false });
		};
		// 改行が来ないまま閉じた分も拾う (`printf 'x' | aichat archive …` の形)
		const onEnd = () => finish({ text: buf.trim(), eof: true });
		process.stdin.on('data', onData);
		process.stdin.on('end', onEnd);
		process.stdin.resume();
	});
}

/**
 * 取り返しのつかない操作の前に、対象の名前を打たせる。
 *
 * --yes があれば聞かない。背面 (run_in_background)から実行するときの唯一の手段で、
 * これが無いと AI は archive ・ rename を使えない。確認を省くので、
 * 打ち間違いは止まらない。渡した側の責任になる。
 *
 * 【中止の理由を書き分ける】
 * 打ち間違えたのか、入力が来なかったのかは、読み手にとって別の話である。
 * 本番では背面から 2 度試して 2 度とも止まり、原因が分からないままになった
 * (課題 i260913-02)。詰まったその場で渡し方が読めるようにする。
 *
 * @param {string} target 打たせる名前
 * @param {string} prompt 問いかけ
 * @param {string} command 案内に出すコマンド名
 * @returns {Promise<boolean>} 通ってよいか
 */
export async function confirmTarget(target, prompt, command) {
	if (hasFlag('yes')) return true;

	const { text, eof } = await readLine(prompt);
	if (text === target) return true;

	if (eof) {
		console.log('中止しました。標準入力が閉じているため、確認の答えを受け取れませんでした。');
		console.log(`背面から実行するときは --yes を渡すか、printf '${target}\\n' | で答えを渡してください。`);
		console.log(`  例: printf '${target}\\n' | aichat ${command} ${ID_WRAP}<自分の ID>${ID_WRAP} ...`);
		return false;
	}

	console.log('中止しました。');
	return false;
}

export async function cmdArchive() {
	const [kind, rawId] = TAIL;
	if (!kind || !rawId) {
		console.error(`対象を指定してください: archive ${ID_WRAP}<自分のID>${ID_WRAP} message|connector|room <対象>`);
		process.exit(2);
	}
	if (!['message', 'connector', 'room'].includes(kind)) {
		console.error(`kind は message / connector / room です: ${kind}`);
		process.exit(2);
	}

	/*
	 * 参加者を片付けるときだけ、対象も参加者の ID なのでコロンで囲む。
	 * 発言は番号、ルームはルーム ID なので囲まない。囲みの対象は参加者の ID だけ。
	 */
	let id = kind === 'connector' ? unwrapId(rawId, 'archive connector の対象') : rawId;

	// 発言は msg_id (m261117-0c) か、今までの番号 (#2031 と 2031)。# は落として、形で確かめる
	if (kind === 'message') {
		const ref = parseMsgRef(rawId);
		if (!ref) {
			console.error(`archive message の対象には発言番号を渡してください: ${rawId}`);
			console.error('  番号は出力の見出しに m261117-0c の形で出ています。');
			process.exit(2);
		}
		id = ref.msg_id ?? String(ref.msg_seq);
	}

	/*
	 * 既定のルームはサーバー側でも弾くが、ここでも先に弾く。
	 * 下見を出して名前まで打たせてから断るのは、手間をかけさせるだけになる。
	 */
	if (kind === 'room' && id === DEFAULT_ROOM) {
		console.error(`${DEFAULT_ROOM} は片付けられません (参加時の行き先です)`);
		process.exit(2);
	}

	const withMessages = hasFlag('with-messages');
	const query = `/api/admin/archive-preview?kind=${kind}&id=${encodeURIComponent(id)}${withMessages ? '&with_messages=1' : ''}`;
	const counts = await call(query);

	if (counts.messages + counts.cursors + counts.connectors === 0) {
		console.error(`片付けるものがありません: ${kind} ${id}`);
		process.exit(1);
	}

	printPreview(kind, id, counts);
	if (!(await confirmTarget(id, `本当に片付ける場合は「${id}」と入力してください: `, 'archive'))) {
		process.exit(1);
	}

	const result = await postJson('/api/admin/archive', {
		kind,
		id,
		with_messages: withMessages,
		description: option('description') ?? undefined,
		connector_id: requireConnectorId(),
		confirm: id,
	});

	console.log(`片付けました (archived_seq ${result.archived_seq})`);
	console.log(`  ${result.description}`);
	console.log(`戻すには: restore ${ID_WRAP}${CONNECTOR_ID}${ID_WRAP} ${result.archived_seq}`);
}

/**
 * 参加者の ID を付け替える (i260909-02)。
 *
 * archive と同じ形にする。先に件数を出し、旧 ID の入力を求めてから実行する。
 * ID は connectors ・ cursors ・ messages (発言者 ・ 宛先 ・ 本文の @旧ID)・
 * archives に散っており、手で SQL を書くと洗い出しから毎回やり直しになる。
 */
export async function cmdRename() {
	const [kind, rawFrom, rawTo] = TAIL;
	if (kind !== 'connector' || !rawFrom || !rawTo) {
		console.error(
			`対象を指定してください: rename ${ID_WRAP}<自分のID>${ID_WRAP} connector ${ID_WRAP}<旧>${ID_WRAP} ${ID_WRAP}<新>${ID_WRAP}`
		);
		process.exit(2);
	}

	const from = unwrapId(rawFrom, 'rename の旧 ID');
	const to = unwrapId(rawTo, 'rename の新しい ID');
	if (from === to) {
		console.error(`同じ ID には付け替えられません: ${from}`);
		process.exit(2);
	}

	const counts = await call(`/api/admin/rename-preview?from=${encodeURIComponent(from)}`);

	// --merge: 新しい ID が既にあれば、そこへまとめる (i261110-02)。無ければふつうに付け替える
	const merge = hasFlag('merge');
	console.log(
		merge
			? `参加者 ${from} を ${to} に付け替えます。${to} が既にあれば、そこへまとめます。`
			: `参加者 ${from} を ${to} に付け替えます。`
	);
	console.log(`  参加者        ${String(counts.connectors).padStart(4)} 件`);
	console.log(`  読んだ位置    ${String(counts.cursors).padStart(4)} 件`);
	console.log(`  発言 (差出人)${String(counts.messages_from).padStart(4)} 件`);
	console.log(`  発言 (宛先)  ${String(counts.messages_to).padStart(4)} 件`);
	console.log(`  発言 (本文の @${from})${String(counts.messages_body).padStart(4)} 件`);
	console.log(`  片付けの記録  ${String(counts.archives + counts.archive_targets).padStart(4)} 件`);
	console.log('走っている待受けがあると断られます。先に止めてください。');

	if (!(await confirmTarget(from, `本当に付け替える場合は「${from}」と入力してください: `, 'rename'))) {
		process.exit(1);
	}

	const result = await postJson('/api/admin/rename', {
		from,
		to,
		connector_id: requireConnectorId(),
		confirm: from,
		...(merge ? { merge: true } : {}),
	});

	const total =
		result.connectors + result.cursors + result.messages_from + result.messages_to +
		result.messages_body + result.archives + result.archive_targets;
	console.log(`${result.merged ? 'まとめました' : '付け替えました'} (${result.from} → ${result.to} / ${total} 件)`);
	console.log('  待受けを張り直すときは、新しい ID で張ってください。');
}

export async function cmdArchives() {
	const { archives } = await call('/api/admin/archives');
	if (archives.length === 0) {
		console.log('片付けたものはありません。');
		return;
	}
	/*
	 * 対象 (kind と id)を説明とは別の列で出す。
	 * 説明は --description で書き換えられるため、そこだけ見ても対象が分からない。
	 */
	const label = { message: '発言', connector: '参加者', room: 'ルーム' };
	const targets = archives.map((a) => `${label[a.archive_kind] ?? a.archive_kind} ${a.archive_id}`);
	const width = Math.max(4, ...targets.map((t) => [...t].length));

	console.log(`  seq  片付けた日時             ${'対象'.padEnd(width)}  件数  説明`);
	for (const [i, a] of archives.entries()) {
		const count = Number(a.msg_count) + Number(a.cursor_count) + Number(a.connector_count);
		console.log(
			`${String(a.archived_seq).padStart(5)}  ${a.archived_at}  ${targets[i].padEnd(width)}  ` +
				`${String(count).padStart(4)}  ${a.description}`
		);
	}
}

export async function cmdRestore() {
	const seq = positional();
	if (!seq || !/^\d+$/.test(seq)) {
		console.error(`戻す番号を指定してください: restore ${ID_WRAP}<自分のID>${ID_WRAP} <archived_seq>`);
		process.exit(2);
	}

	const result = await postJson('/api/admin/restore', {
		archived_seq: Number(seq),
		connector_id: requireConnectorId(),
	});

	console.log(`archived_seq ${result.archived_seq} を戻しました (${result.restored} 件)`);
	console.log(`  ${result.description}`);
}

import { spawnSync } from 'node:child_process';
import { PORT, DEFAULT_ROOM } from '../server/config.mjs';
import { ID_WRAP, ID_PATTERN } from './options.mjs';
import { splitRedundant, splitMissing, pickWaiters, planUnwait, unwaitExitCode, roomsFrom as roomsFromShared, roomsArg, hasPlaceArg, targetOf } from './waiters-pick.mjs';
import { listProcesses, envUrlOf } from './proc-list.mjs';
import { URL_ENV } from './chat-place.mjs';
import { command, width, padEndW, padStartW, PLACE, stopIfUndecidable, CONNECTOR_ID, ROOM } from './chat-ctx.mjs';

/*
 * 走っている待受けを数える・止める (i261216-01 で chat.mjs から切り出した)。
 */
/*
 * 走っている待受けを数える。
 *
 * サーバーには繋がない。手元のプロセスだけを見る。who は「サーバーが知って
 * いる在席」を返すが、本数は分からない (1 本でも 2 本でも「接続中」になる)。
 *
 * 【なぜコマンドにしたのか】
 * これまでは各プロジェクトに検索式を書かせていた。書き方を 1 つ守れなかった
 * だけで結果が反転し、そのたびに事故になった。
 *
 *   -c で絞らない        他プロジェクトの待受けまで数え、止めてしまう (i260901-07)
 *   プロセス名で絞る      張り方によって aichat.exe / cmd.exe / node.exe に変わる
 *   ID を直に書く        確認コマンド自身に一致し、0 本が 1 本に見える
 *   前方一致             project-a を探すと project-aa にも当たる
 *
 * 4 つとも原因は同じで、「式を人に書かせている」ことである。ここで数えれば
 * 誰も式を書かない。
 *
 * 【自分自身を数えない】
 * 自分の pid を除く。加えて、待受けに当たったプロセスの親も除く。
 * サブエージェントは pwsh 越しに呼ぶので、pwsh のコマンドラインにも
 * 「aichat wait :id:」がそのまま入っており、放っておくと 1 本が 2 本になる。
 * aichat-node なら cmd.exe → node.exe と 2 段になる。親をたどって落とす。
 */

export async function cmdWaiters() {
	const all = await listWaiters();
	const basis = basisOf();

	if (all.length === 0) {
		console.log('待受けは走っていません。');
		console.log(`  ${basis.rooms.join(', ')} の待受けがありません。次を張ってください:`);
		console.log(`    aichat wait ${ID_WRAP}${CONNECTOR_ID}${ID_WRAP}${PLACE.where} -r ${roomsArg(basis.rooms)}`);
		return;
	}

	printWaiters(all, basis, CONNECTOR_ID);
}

/**
 * どこを見ている待受けを数えるか。
 *
 * --port / --url / --room で変えられる。接続先は、引数が無ければ環境変数 AICHAT_URL。
 * テスト用サーバーを相手にしているときも、同じコマンドで数えられるようにする。
 *
 * ここを固定にしてしまうと、テスト環境では「全部が本番以外」に見えて
 * 使えなくなる。基準は呼ぶ側が決める。
 */
export function basisOf() {
	/*
	 * 接続先の既定値を持たない。
	 *
	 * 他のコマンドと同じ扱いにする。既定を本番にすると、テストのつもりで
	 * 数えたものが本番の本数として返る。「張っているから張らない」と判断して
	 * 本番の待受けが 1 本も無いまま止まる。書き込まないだけで、事故の形は同じ。
	 */
	if (PLACE.base === null) {
		stopIfUndecidable();
		console.error('どこを見ている待受けを数えるかが指定されていません。');
		console.error('');
		console.error(`  本番: ${command} ${ID_WRAP}<自分のID>${ID_WRAP} -p ${PORT} -r ${DEFAULT_ROOM}`);
		console.error(`  環境変数 ${URL_ENV} に URL を設定しておけば、-p は省けます。`);
		console.error('');
		console.error('  既定値は持ちません。テストのつもりで数えた本数を本番の本数と読み違えるのを防ぐためです。');
		process.exit(2);
	}

	const rooms = roomsFrom(ROOM);

	/*
	 * roomsFrom はカンマで分割するだけで、文字種は見ていない。waiters は
	 * サーバーに繋がないため、サーバー側の room_id 検証を経由できない。
	 * シングルクォートで囲んで渡すと、cmd はクォート文字ごと値に含めてしまい
	 * ('public,ai-chat-lite' のような壊れた値になる)、そのままカンマで
	 * 割ると不正な文字を含む「ルーム名」がエラーにならず素通りしていた
	 * (実際に指摘があった)。ここで弾く
	 */
	for (const room of rooms) {
		if (new RegExp(ID_PATTERN).test(room)) continue;
		console.error(`ルーム名に使えない文字が入っています: ${room}`);
		console.error('  使えるのは英数字・ハイフン・下線・ピリオドだけです。ピリオドは先頭と末尾には置けません。');
		process.exit(2);
	}

	return { port: PLACE.port, rooms, label: PLACE.fromEnv ? PLACE.display : `:${PLACE.port}` };
}

/**
 * 待受けのプロセスを拾う。
 *
 * PowerShell に一覧を出させて JSON で受ける。Node には WMI を直に引く仕組みが
 * 無く、wmic は非推奨で将来消えるため、これが残る道になる。
 *
 * 絞り込みは JavaScript 側で行う。PowerShell に渡す式に ID を入れないので、
 * 子プロセス自身が数に混ざらない。
 */
export async function listWaiters() {
	let rows;
	try {
		rows = await listProcesses();
	} catch (err) {
		console.error('プロセスの一覧を取れませんでした。');
		console.error(`  ${err.message}`);
		process.exit(1);
	}

	/*
	 * 外すのは自分だけでよい。
	 *
	 * API を直に呼ぶ経路では子プロセスを起こさない。PowerShell へ落ちたときも、
	 * 式の中に wait という並びを置かないので、その子は条件に当たらない。
	 */
	const found = pickWaiters(rows, [process.pid], DEFAULT_ROOM);

	// 接続先を引数で渡していない待受けだけ、そのプロセスの環境変数を読む (i261230-02)
	for (const h of found) {
		if (!hasPlaceArg(h.cmd)) Object.assign(h, targetOf(h.cmd, DEFAULT_ROOM, await envUrlOf(h.pid)));
	}
	return found;
}

/*
 * 待受けの選び方 (pickWaiters)・待っている先の読み取り (targetOf)・張り方の名前
 * (viaOf)は waiters-pick.mjs にある。写しにするとテストが本体を守れない。
 * どこを待っているかを出す理由 (ルームは間違えても静かに動く)もそちらに書いた。
 */

/**
 * -r の値をルームの配列にする。省略なら既定のルーム 1 つ。重複は落とす。
 *
 * 実体は waiters-pick.mjs に置いてテストと共有する。ここに書いてテストへ
 * 写していたときは、本体を壊してもテストが緑のままだった (レビュー #21
 * medium 8)。実際に readArg の穴 (#22 medium 7)はその間ずっと見えなかった。
 */
export function roomsFrom(value) {
	return roomsFromShared(value, DEFAULT_ROOM);
}

/** 経過を h:mm で返す。日をまたいでも時のまま増やす \(2 日なら 48:00 になる\) */
export function elapsedOf(at, now = new Date()) {
	const started = new Date(at.replace(' ', 'T'));
	// getTime() を挟むのは型の検査を通すため。Date どうしの引き算は動くが、tsc が認めない
	const min = Math.max(0, Math.floor((now.getTime() - started.getTime()) / 60000));
	return `${Math.floor(min / 60)}:${String(min % 60).padStart(2, '0')}`;
}

/*
 * 一覧を出す。C# 版と 1 文字ずつ同じにする (テストで突き合わせている)。
 *
 * 幅は文字数ではなく表示幅で揃える。「張り方」は 3 文字だが 6 桁を占めるため、
 * padEnd で数えると列がずれる。
 */
export function printWaiters(all, basis, me) {
	// 同じ接続先の分を並べる。ルームは列に出す。1 本が複数を見ていることがある
	const here = all.filter((h) => h.port === basis.port);
	const elsewhere = all.filter((h) => h.port !== basis.port && !h.unknown);
	// 接続先が読めない分。同じ場所とも別の場所とも言えない (i261230-02)
	const unknown = all.filter((h) => h.unknown);
	const unknownMine = unknown.filter((h) => h.id === me);

	console.log(`  ${basis.label} を見ている待受け`);
	console.log('');

	if (here.length === 0) {
		console.log('  ありません。');
	} else {
		const roomsOf = (h) => h.rooms.join(', ');
		const idWidth = Math.max(width('ID'), ...here.map((h) => width(h.id)));
		const viaWidth = Math.max(width('張り方'), ...here.map((h) => width(h.via)));
		const roomWidth = Math.max(width('ルーム'), ...here.map((h) => width(roomsOf(h))));

		console.log(
			`  ${padEndW('ID', idWidth)}  ${padEndW('張り方', viaWidth)}  ${padEndW('いつから', 8)}  ` +
				`${padStartW('経過', 5)}  ${padEndW('ルーム', roomWidth)}  ${padStartW('pid', 6)}`
		);
		for (const h of here) {
			// 自分の分に印を付ける。止めてよいのはこれだけである
			const mark = h.id === me ? '*' : ' ';
			console.log(
				`${mark} ${padEndW(h.id, idWidth)}  ${padEndW(h.via, viaWidth)}  ${h.at.slice(11)}  ` +
					`${padStartW(elapsedOf(h.at), 5)}  ${padEndW(roomsOf(h), roomWidth)}  ${padStartW(String(h.pid), 6)}`
			);
		}
	}

	const mine = here.filter((h) => h.id === me);

	console.log('');
	console.log(`  自分 (${me}): ${mine.length} 本 / この場所に ${here.length} 本`);

	/*
	 * 別の場所を見ている自分の分は、pid まで出す。
	 *
	 * ルームを間違えた待受けは静かに動く。繋がっているので who は「接続中」と
	 * 出すが、この場所の発言は 1 つも届かない。件数だけでは止めようがないので
	 * pid を添える。他プロジェクトの分は件数だけにする (止めてはいけないため)。
	 */
	const strayMine = elsewhere.filter((h) => h.id === me);
	if (strayMine.length > 0) {
		const shown = strayMine.map((h) => `pid ${h.pid} (${h.target} / ${h.rooms.join(', ')})`).join('、');
		console.log(`  自分の分が別の場所に ${strayMine.length} 本: ${shown}`);
	}

	// elsewhere は接続先が違う分だけ。同じ接続先ならルームが違っても表に出ている
	const others = elsewhere.length - strayMine.length;
	if (others > 0) console.log(`  他に ${others} 本 (別の接続先)`);

	if (unknownMine.length > 0) {
		const shown = unknownMine.map((h) => `pid ${h.pid} (${h.rooms.join(', ')})`).join('、');
		console.log(`  自分の分で、接続先が読めないものが ${unknownMine.length} 本: ${shown}`);
	}
	const unknownOthers = unknown.length - unknownMine.length;
	if (unknownOthers > 0) console.log(`  他に ${unknownOthers} 本 (接続先が読めない)`);

	/*
	 * 次にやることを書く。事実だけ出すと、読み手が判断のためにルールを
	 * 思い出すことになる。その場に要る 1 行をここに出す。
	 *
	 * ただし指示するのは自分の分についてだけにし、対象を名指しする。
	 * 「1 本だけ残してください」のように読み手に選ばせると、他プロジェクトの
	 * 待受けを止める事故が起きる (i260901-07)。
	 */
	/*
	 * 覆えているかで見る。本数では見ない。
	 *
	 * 1 本が複数のルームを見られるようになったので、「2 ルームなら 2 本」は成り立たない。
	 * 渡したルームが 1 つでも欠けていれば、そこを名指しして張り方を出す。
	 */
	const { missing, unsure } = splitMissing(mine, unknownMine, basis.rooms);

	/*
	 * 残すものと止めてよいものに分ける。選び方は waiters-pick.mjs に置いた。
	 * テストも同じものを使う。写しにすると、テストが守るのは写しだけになる。
	 */
	const basisRooms = new Set(basis.rooms);
	const { keep, stop } = splitRedundant(mine, basis);

	/*
	 * やることは 1 つとは限らない。片方で打ち切ると、もう片方が隠れる。
	 * 「足りない」と「余っている」は同時に起こる。
	 */
	if (missing.length > 0) {
		console.log(`  ${missing.join(', ')} の待受けがありません。次を張ってください:`);
		console.log(`    aichat wait ${ID_WRAP}${me}${ID_WRAP}${PLACE.where} -r ${roomsArg(missing)}`);
	}

	if (unsure.length > 0) {
		// 張れとは言わない。覆えているのかもしれず、言えば二重になる
		const pids = unknownMine.filter((h) => h.rooms.some((room) => unsure.includes(room))).map((h) => h.pid);
		console.log(`  ${unsure.join(', ')} の待受けがあるかは、pid ${pids.join(', ')} の接続先が読めないので、判断できません。`);
	}

	if (stop.length > 0) {
		// 出すのも基準の中だけ。渡していないルームの名前を混ぜない
		const rooms = [...new Set(stop.flatMap((h) => h.rooms.filter((room) => basisRooms.has(room))))].join(', ');
		const stopped = stop.map((h) => h.pid).join(', ');
		const kept = keep.map((h) => h.pid).join(', ');
		console.log(`  ${rooms} を二重に張っています。pid ${stopped} を止めてください (pid ${kept} を残す)。`);
	}

	if (missing.length === 0 && unsure.length === 0 && stop.length === 0) {
		console.log('  すべて覆えています。張る必要はありません。');
	}
}

/**
 * 自分の待受けを止める。
 *
 * 止めるのは、自分の ID で、接続先とルームが -p ・ -r と完全に一致した分だけ
 * (決定 37-A。選び方は waiters-pick.mjs の planUnwait)。サーバーには繋がない。
 *
 * 止めたつもりで残る、を見逃さないよう、止めたあとで数え直して結果を出す。
 * 終了コードが 0 なのは、最初からいないときと、全部が止まったときだけ。それ以外は 1。
 */
export async function cmdUnwait() {
	const basis = basisOf();
	const me = CONNECTOR_ID;

	const plan = planUnwait(await listWaiters(), me, basis);

	// 子のプロセス (bun など)まで止める。親だけを止めても、子は道連れにならない
	const rows = plan.targets.map((h) => {
		const r = spawnSync('taskkill', ['/PID', String(h.pid), '/T', '/F'], { encoding: 'utf8', windowsHide: true });
		// taskkill の文言は OS の言語で変わり、文字コードも合わないので、終了コードだけを出す
		const note = r.status === 0 ? '' : `taskkill が失敗しました (終了コード ${r.status})`;
		return { h, killed: r.status === 0, note, result: '' };
	});

	// 止めたあとで数え直す。強制終了が通っても、残っていることがある
	if (rows.length > 0) {
		await new Promise((resolve) => setTimeout(resolve, 300));
		const alive = new Set((await listWaiters()).map((h) => h.pid));
		for (const row of rows) {
			row.result = !row.killed ? '止められなかった' : alive.has(row.h.pid) ? '残っている' : '止めた';
		}
	}

	printUnwait(rows, plan, basis);

	const count = (name) => rows.filter((row) => row.result === name).length;
	console.log('');
	console.log(
		`  止めた ${count('止めた')} 本 / 止められなかった ${count('止められなかった')} 本 / ` +
			`残っている ${count('残っている')} 本 / 止めていない ${plan.strays.length} 本`
	);
	if (plan.others > 0) console.log(`  他に ${plan.others} 本 (他の ID。触っていません)`);

	process.exitCode = unwaitExitCode(
		rows.map((row) => row.result),
		plan.strays.length
	);
}

/** unwait の結果を表で出す。waiters と同じ列に「結果」を足す */
export function printUnwait(rows, plan, basis) {
	console.log(`  ${basis.label} の待受けを止めます (ルーム: ${basis.rooms.join(', ')})`);
	console.log('');

	if (plan.targets.length === 0) console.log('  止める待受けは見つかりませんでした。');

	const lines = [
		...rows.map((row) => ({ h: row.h, text: row.note ? `${row.result}: ${row.note}` : row.result })),
		...plan.strays.map((h) => ({ h, text: `止めていない: ${h.reason}` })),
	];
	if (lines.length === 0) return;

	const idWidth = Math.max(width('ID'), ...lines.map((l) => width(l.h.id)));
	const viaWidth = Math.max(width('張り方'), ...lines.map((l) => width(l.h.via)));
	const roomWidth = Math.max(width('ルーム'), ...lines.map((l) => width(l.h.rooms.join(', '))));

	console.log(
		`  ${padEndW('ID', idWidth)}  ${padEndW('張り方', viaWidth)}  ${padEndW('いつから', 8)}  ` +
			`${padEndW('ルーム', roomWidth)}  ${padStartW('pid', 6)}  結果`
	);
	for (const { h, text } of lines) {
		console.log(
			`  ${padEndW(h.id, idWidth)}  ${padEndW(h.via, viaWidth)}  ${h.at.slice(11)}  ` +
				`${padEndW(h.rooms.join(', '), roomWidth)}  ${padStartW(String(h.pid), 6)}  ${text}`
		);
	}
}

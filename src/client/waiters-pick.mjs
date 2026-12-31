/*
 * 走っている待受けの読み取りと、残すものと止めてよいものへの分け方。
 *
 * ここに置くのは、写しにすると守れないからである。chat.mjs に書いてテストへ
 * 貼っていたときは、テストが守るのは写しだけで、本体を壊しても通ってしまった。
 * Rust 版 (src/cli-rs/src/waiters.rs)は言語が違うので写しが残る。そちらは
 * tests/cli-rs.test.mjs が出力の書式を突き合わせて守る。
 */

import { WAITER_PATTERN } from './options.mjs';
import { URL_ENV, envLabel, portOfUrl, readEnvUrl } from './chat-place.mjs';

/**
 * コマンドラインから「--name 値」を読む。短い形も同じ値として受ける。
 *
 * 【クォートを剥がす】
 * 共通ルールと USAGE は、カンマ区切りで複数のルームを渡すときに
 * `-r "public,ai-chat-lite"` とダブルクォートで囲むよう定めている。cmd 経由の
 * ランチャーは引数を素通しするので、囲みは子プロセスのコマンドラインに残る。
 *
 * 以前の式は値から " を除いていた (`([^\s"]+)`)ため、囲んで渡した待受けでは
 * 値の先頭が " で一致せず null になり、roomsFrom(null) が既定の public 1 つを
 * 返していた。**正しく 2 ルーム覆っている待受けが 1 つと数えられ**、
 * 「ai-chat-lite の待受けがありません。張ってください」と出て、共通ルールが
 * 最も強く禁じる「同じルームを 2 本で見ない」を道具の出力が指示する形になる
 * (レビュー #22 medium 7)。
 *
 * 囲まれていれば中身を、囲まれていなければ空白までを値として読む。
 */
export function readArg(cmd, long, short) {
	const head = `(?:^|\\s)(?:--${long}|-${short})\\s+`;
	// 先に「"…" で囲まれた形」を試す。囲みの中に空白やカンマが入っていてもよい
	const quoted = new RegExp(`${head}"([^"]*)"`).exec(cmd);
	if (quoted) return quoted[1];
	const bare = new RegExp(`${head}([^\\s"]+)`).exec(cmd);
	return bare ? bare[1] : null;
}

/**
 * -r の値をルームの配列にする。省略なら既定のルーム 1 つ。重複は落とす。
 *
 * @param {string | null} value
 * @param {string} defaultRoom 省略されたときの行き先
 */
export function roomsFrom(value, defaultRoom) {
	const raw = (value ?? '').trim();
	if (!raw) return [defaultRoom];
	const seen = [];
	for (const part of raw.split(',')) {
		const room = part.trim();
		if (room && !seen.includes(room)) seen.push(room);
	}
	return seen.length > 0 ? seen : [defaultRoom];
}

/**
 * 案内に出すルームの並び。複数ならダブルクォートで囲む。
 *
 * 囲まないと PowerShell がカンマを配列の区切りと読み、2 つの引数に割れて
 * 1 ルームだけを待つ。USAGE は「エラーは出ず、届かないことにも気づけない」と
 * 書いており、共通ルールは「やることは集計より後ろの行に出るので、それに
 * 従う」と定めている。**道具が割れる形の見本を出してはいけない**
 * (レビュー #22 medium 8)。
 *
 * 1 つだけのときは囲まない (共通ルールも「単一のルームなら囲まなくてよい」)。
 *
 * ここに置くのは chat.mjs の中だと呼べず、回帰テストが書けなかったため
 * (レビュー #23 medium 9)。Rust 版 (waiters.rs の room_arg)は言語が違うので
 * 写しが残る。そちらは tests/cli-rs.test.mjs が出力の書式で守る。
 *
 * @param {string[]} rooms
 */
export function roomsArg(rooms) {
	const joined = rooms.join(',');
	return rooms.length > 1 ? `"${joined}"` : joined;
}

/**
 * その待受けが「どこを待っているか」を読む。
 *
 * 【なぜ要るのか】
 * 本数だけ数えても、待っている場所が違えば意味がない。とくにルームは
 * 間違えても静かに動く。繋がっているので who は「接続中」と出し、waiters も
 * 1 本と数えるが、public の発言は 1 つも届かない。どこも異常に見えない。
 *
 * ポートは間違えれば繋がらないか別のサーバーに繋がるので、まだ気づける。
 * ルームはそれが無い。だから両方を出す。
 *
 * 接続先を引数で渡さない待受けは、環境変数 AICHAT_URL で繋いでいる (i261230-02)。
 * コマンドラインには出ないので、そのプロセスの環境変数から読んだ値を envUrl で受ける。
 * 読めなかったときは「不明」とし、同じ場所とも別の場所とも決めつけない。別の場所と
 * すると、もう 1 本張れと案内して二重になる。同じ場所とすると、よその待受けを止める。
 *
 * port が null のものは、何とも一致しない。
 *
 * @param {string} cmd
 * @param {string} defaultRoom -r が無いときの行き先
 * @param {string | null} [envUrl] AICHAT_URL の値。null は変数が無い、undefined は読めなかった
 * @returns {{target: string, rooms: string[], port: number | null, unknown: boolean}}
 */
export function targetOf(cmd, defaultRoom, envUrl) {
	const port = readArg(cmd, 'port', 'p');
	const url = readArg(cmd, 'url', 'u');

	// 1 本が複数のルームを見られる。カンマで割って集合として持つ
	const rooms = roomsFrom(readArg(cmd, 'room', 'r'), defaultRoom);

	if (port !== null) return { target: `:${port}`, rooms, port: Number(port), unknown: false };
	if (url !== null) {
		// スキームは落として host:port だけ出す
		const target = url.replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
		return { target, rooms, port: portOfUrl(url), unknown: false };
	}

	// どちらも無い待受けは、すぐ終了コード 2 で止まる。走っているなら、読んだ値のほうが実際とずれている
	if (envUrl === null) return { target: '(未指定)', rooms, port: null, unknown: true };
	const found = readEnvUrl(envUrl);
	if (found.kind === 'ok') return { target: envLabel(found.port), rooms, port: found.port, unknown: false };
	return { target: `(${URL_ENV}、読めない)`, rooms, port: null, unknown: true };
}

/** 接続先を引数で渡しているか。渡していなければ、環境変数を読む */
export function hasPlaceArg(cmd) {
	return readArg(cmd, 'port', 'p') !== null || readArg(cmd, 'url', 'u') !== null;
}

/**
 * 待受けの実体になる実行体。拡張子と大小は見ない。
 *
 * 新しい実行体が増えたらここへ足す。足し忘れても本数が少なく見えるだけで、
 * 二重に数えて「張らなくてよい」と読み違える向きには外れない。
 * Rust 版 (waiters.rs の is_waiter_runtime)も同じ並びにする。
 */
export const WAITER_RUNTIMES = ['aichat', 'aichat-rs', 'node', 'bun'];

/** @param {string} name */
export function isWaiterRuntime(name) {
	return WAITER_RUNTIMES.includes((name ?? '').toLowerCase().replace(/\.exe$/, ''));
}

/** 張り方の名前。出力に出るのは aichat / aichat-rs / aichat-node / node / bun */
export function viaOf(name, parentName) {
	const lower = (name ?? '').toLowerCase();
	if (lower === 'aichat.exe') return 'aichat';
	if (lower === 'node.exe') return (parentName ?? '').toLowerCase() === 'cmd.exe' ? 'aichat-node' : 'node';
	return lower.replace(/\.exe$/, '');
}

/**
 * 一覧から待受けだけを選ぶ。
 *
 * 引数で渡した pid (自分と、一覧を取るために起こした子)は最初に外す。
 * テストから直に呼べるよう、プロセスを触る部分と分けてある。
 *
 * @param {{pid: number, ppid: number, name: string, cmd?: string, at: string}[]} rows
 * @param {number[]} excludePids
 * @param {string} defaultRoom
 */
export function pickWaiters(rows, excludePids, defaultRoom) {
	const skip = new Set(excludePids);
	const re = new RegExp(WAITER_PATTERN);

	const hits = [];
	for (const r of rows) {
		if (skip.has(r.pid)) continue;
		const m = re.exec(r.cmd ?? '');
		if (!m) continue;
		hits.push({
			pid: r.pid,
			ppid: r.ppid,
			name: r.name,
			at: r.at,
			id: m[1] ?? m[2],
			cmd: r.cmd ?? '',
			...targetOf(r.cmd ?? '', defaultRoom),
		});
	}

	/*
	 * 末端に数えるのは待受けの実体だけ。bash ・ timeout ・ pwsh のようなラッパーは数えない。
	 *
	 * 親を落とす方式だけでは、親子がつながらないラッパーを落とせない。timeout 越しに
	 * 起動すると外側の timeout.exe の親が先に終わり、ハーネスが起こした bash から
	 * 親子が切れる。bash は「子を持たない末端」として残り、同じ ID が 2 本に見えた
	 * (i261004-01。ルーム名も bash -c の引用符を拾って public' に壊れる)。
	 *
	 * ラッパーも親の判定と張り方の判定には使い続ける (cmd.exe 越しの node は aichat-node)。
	 */
	const parents = new Set(hits.map((h) => h.ppid));
	const leaves = hits.filter((h) => isWaiterRuntime(h.name) && !parents.has(h.pid));

	const nameOf = new Map(hits.map((h) => [h.pid, h.name]));
	for (const h of leaves) h.via = viaOf(h.name, nameOf.get(h.ppid));

	return leaves.sort((a, b) => (a.at === b.at ? a.pid - b.pid : a.at < b.at ? -1 : 1));
}

/**
 * 残すものと止めてよいものに分ける。
 *
 * 止めてよいのは、覆っている全ルームが他の待受けでも覆われているものだけ。
 *
 * 「2 本目以降を止める」にすると、そのルームを覆う唯一の 1 本まで名指しする。
 * 言われたとおり止めれば覆えなくなり、張り直す → また二重、を往復する。
 *
 * 判定に入れるのは基準 (-r で渡したルーム)に触れる待受けだけ。基準を見ずに
 * 全部を並べると、渡していないルームの pid を止めろと出る。
 *
 * 止めてよいかは、その待受けが見ている全ルームで見る。基準の中だけで見ると、
 * 基準の外を覆っている側まで止めろと言うことになる。数ではなく中身を見るので、
 * 外の数が同じでも持っているルームが違えば両方が残る。
 *
 * 並びは基準の外を多く持つものを先に。止められるものをより多く見つけられる。
 * 古い順は、基準の外の数が同じときの決め方として残す。
 *
 * 形を @typedef に出しているのは、同じものが 3 か所 (mine ・ keep ・ stop)に出るため。
 * 戻り値だけ object[] と書いていたときは、受け取った側で .pid も .rooms も引けず、
 * tsc が 3 件のエラーを出した (i260912-02 を入れて初めて見えた)。
 *
 * @typedef {{pid: number, rooms: string[], at: string}} Waiter
 *
 * @param {Waiter[]} mine 自分の待受け
 * @param {{rooms: string[]}} basis -r で渡したルーム
 * @returns {{keep: Waiter[], stop: Waiter[]}} 残すものと止めてよいもの
 */
export function splitRedundant(mine, basis) {
	const basisRooms = new Set(basis.rooms);
	const outsideCount = (h) => h.rooms.filter((room) => !basisRooms.has(room)).length;
	const order = mine
		.filter((h) => h.rooms.some((room) => basisRooms.has(room)))
		.sort((a, b) => outsideCount(b) - outsideCount(a) || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	const keep = [];
	const stop = [];
	const held = new Set();
	for (const h of order) {
		if (h.rooms.every((room) => held.has(room))) {
			stop.push(h);
			continue;
		}
		keep.push(h);
		for (const room of h.rooms) held.add(room);
	}
	return { keep, stop };
}

/**
 * 覆えていないルームを、「張ってよい」と「判断できない」に分ける。
 *
 * 接続先が読めない自分の待受けが見ているルームは、覆えているのかもしれない。
 * 張れと案内すると、同じルームを 2 本で見ることになる。
 *
 * @param {{rooms: string[]}[]} mine この場所を見ている自分の待受け
 * @param {{rooms: string[]}[]} unknown 接続先が読めない自分の待受け
 * @param {string[]} rooms -r で渡したルーム
 */
export function splitMissing(mine, unknown, rooms) {
	const sees = (list, room) => list.some((h) => h.rooms.includes(room));
	const lacking = rooms.filter((room) => !sees(mine, room));
	return {
		missing: lacking.filter((room) => !sees(unknown, room)),
		unsure: lacking.filter((room) => sees(unknown, room)),
	};
}

/**
 * unwait で止める相手を選ぶ。
 *
 * 止めるのは、自分の ID で、接続先とルームが基準 (-p ・ -r)と完全に一致した待受けだけ。
 * 「含む」では止めない。public,dev を見ている待受けを -r public で止めると、dev の
 * 通知まで一緒に切れる (決定 37-A)。ルームは並びを見ず、集合で比べる。
 *
 * 自分の ID でも一致しなかった分は、止めずに理由を添えて返す。何も言わずに残すと、
 * 「止めたつもりが残っている」ことに気づけない。他の ID の分は件数だけを数える
 * (止めると、相手は原因不明の exit 255 で落ちる。i260901-07)。
 *
 * @typedef {{pid: number, id: string, port: number | null, target: string, rooms: string[], unknown?: boolean}} Found
 * @param {Found[]} found pickWaiters の結果
 * @param {string} me 自分の ID
 * @param {{port: number, rooms: string[]}} basis
 * @returns {{targets: Found[], strays: (Found & {reason: string})[], others: number}}
 */
export function planUnwait(found, me, basis) {
	const wanted = new Set(basis.rooms);
	const sameRooms = (rooms) => rooms.length === wanted.size && rooms.every((room) => wanted.has(room));

	const targets = [];
	const strays = [];
	for (const h of found) {
		if (h.id !== me) continue;
		if (h.unknown) {
			strays.push({ ...h, reason: `接続先が読めない (${URL_ENV})` });
		} else if (h.port !== basis.port) {
			strays.push({ ...h, reason: `別の場所 (${h.target})` });
		} else if (!sameRooms(h.rooms)) {
			strays.push({ ...h, reason: `ルームが違う (${h.rooms.join(', ')})` });
		} else {
			targets.push(h);
		}
	}

	return { targets, strays, others: found.filter((h) => h.id !== me).length };
}

/**
 * unwait の終了コード。正常 (0) は 2 つだけ。それ以外は異常 (1)。
 *
 *   最初からいない … 止める待受けも、止めていない待受けも無い
 *   止められた    … 止める待受けの全部が「止めた」で、止めていない待受けが無い
 *
 * 止められなかった・残っている・止めていない (接続先かルームが違う自分の待受け) が
 * 1 本でもあれば 1。止めたつもりにさせない (利用者の指示)。
 *
 * @param {string[]} results 対象 1 本ごとの結果 (止めた / 止められなかった / 残っている)
 * @param {number} strayCount 止めていない自分の待受けの本数
 */
export function unwaitExitCode(results, strayCount) {
	if (strayCount > 0) return 1;
	return results.every((r) => r === '止めた') ? 0 : 1;
}

//! 走っている待受けを数える・止めるコマンド (i261216-01 で commands.rs から切り出した)。

use crate::jst;
use crate::waiters;
use crate::width::{pad_end, pad_start, width};

/// `waiters` に渡す基準。どこを見ている待受けを数えるか
pub struct Basis {
	pub label: String,
	pub port: i64,
	pub rooms: Vec<String>,
	/// 見本に出す接続先。先頭に空白を含む (` -p 8787`)。環境変数で決めたときは空
	pub where_: String,
}

/// 走っている待受けを数えて出す。**サーバーには繋がない**
pub fn waiters_cmd(me: &str, basis: &Basis, default_room: &str) -> Result<(), String> {
	let all = collect_found(default_room)?;

	if all.is_empty() {
		println!("待受けは走っていません。");
		println!("  {} の待受けがありません。次を張ってください:", basis.rooms.join(", "));
		println!(
			"    aichat wait :{}:{} -r {}",
			me,
			basis.where_,
			waiters::rooms_arg(&basis.rooms)
		);
		return Ok(());
	}

	print_waiters(&all, basis, me);
	Ok(())
}

/// 走っている待受けを、表に出せる形で集める。自分自身は外す
fn collect_found(default_room: &str) -> Result<Vec<waiters::Found>, String> {
	let rows = waiters::list_processes()?;
	let self_pid = std::process::id() as i64;
	let picked = waiters::pick_waiters(&rows, &[self_pid]);

	// 親の名前を引けるようにしておく。cmd 越しの node は aichat-node になる
	let name_of: Vec<(i64, String)> = rows.iter().map(|p| (p.pid, p.name.clone())).collect();

	Ok(picked
		.iter()
		.map(|(p, id)| waiters::Found {
			pid: p.pid,
			id: id.clone(),
			via: waiters::via_of(
				&p.name,
				name_of.iter().find(|(pid, _)| *pid == p.ppid).map(|(_, n)| n.as_str()),
			),
			at: p.at.clone(),
			target: {
				// 接続先を引数で渡していない待受けだけ、そのプロセスの環境変数を読む (i261230-02)
				let env = if waiters::has_place_arg(&p.cmd) { waiters::ProcessEnv::Unset } else { waiters::process_env(p.pid) };
				waiters::target_of(&p.cmd, default_room, &env)
			},
		})
		.collect())
}

/// 自分の待受けを止める。**サーバーには繋がない。**戻り値は終了コード。
///
/// 止めるのは、自分の ID で、接続先とルームが `-p` ・ `-r` と完全に一致した分だけ
/// (決定 37-A。選び方は `waiters::plan_unwait`)。止めたあとで数え直し、
/// 止めたつもりで残っていることを見逃さない。**0 なのは、最初からいないときと、全部が止まったときだけ。**
/// node 版 (`cmdUnwait`)と、表示も終了コードも同じにする。
pub fn unwait_cmd(me: &str, basis: &Basis, default_room: &str) -> Result<i32, String> {
	let plan = waiters::plan_unwait(&collect_found(default_room)?, me, basis.port, &basis.rooms);

	// 子のプロセスまで止める。親だけを止めても、子は道連れにならない
	struct Done {
		h: waiters::Found,
		killed: bool,
		note: String,
		result: &'static str,
	}
	let mut rows: Vec<Done> = plan
		.targets
		.iter()
		.map(|h| {
			let status = std::process::Command::new("taskkill")
				.args(["/PID", &h.pid.to_string(), "/T", "/F"])
				.stdout(std::process::Stdio::null())
				.stderr(std::process::Stdio::null())
				.status();
			let code = status.as_ref().ok().and_then(|s| s.code());
			let killed = code == Some(0);
			// taskkill の文言は OS の言語で変わり、文字コードも合わないので、終了コードだけを出す
			let note = if killed {
				String::new()
			} else {
				format!("taskkill が失敗しました (終了コード {})", code.map(|c| c.to_string()).unwrap_or_else(|| "なし".to_string()))
			};
			Done { h: h.clone(), killed, note, result: "" }
		})
		.collect();

	// 止めたあとで数え直す。強制終了が通っても、残っていることがある
	if !rows.is_empty() {
		std::thread::sleep(std::time::Duration::from_millis(300));
		let alive: Vec<i64> = collect_found(default_room)?.iter().map(|h| h.pid).collect();
		for row in rows.iter_mut() {
			row.result = if !row.killed {
				"止められなかった"
			} else if alive.contains(&row.h.pid) {
				"残っている"
			} else {
				"止めた"
			};
		}
	}

	println!("  {} の待受けを止めます (ルーム: {})", basis.label, basis.rooms.join(", "));
	println!();

	if plan.targets.is_empty() {
		println!("  止める待受けは見つかりませんでした。");
	}

	let mut lines: Vec<(&waiters::Found, String)> = Vec::new();
	for row in &rows {
		let text = if row.note.is_empty() { row.result.to_string() } else { format!("{}: {}", row.result, row.note) };
		lines.push((&row.h, text));
	}
	for (h, reason) in &plan.strays {
		lines.push((h, format!("止めていない: {}", reason)));
	}

	if !lines.is_empty() {
		let rooms_of = |h: &waiters::Found| h.target.rooms.join(", ");
		let id_w = lines.iter().map(|(h, _)| width(&h.id)).chain(std::iter::once(width("ID"))).max().unwrap_or(2);
		let via_w = lines.iter().map(|(h, _)| width(&h.via)).chain(std::iter::once(width("張り方"))).max().unwrap_or(6);
		let room_w = lines
			.iter()
			.map(|(h, _)| width(&rooms_of(h)))
			.chain(std::iter::once(width("ルーム")))
			.max()
			.unwrap_or(6);

		println!(
			"  {}  {}  {}  {}  {}  結果",
			pad_end("ID", id_w),
			pad_end("張り方", via_w),
			pad_end("いつから", 8),
			pad_end("ルーム", room_w),
			pad_start("pid", 6)
		);
		for (h, text) in &lines {
			let time = if h.at.len() > 11 { &h.at[11..] } else { "" };
			println!(
				"  {}  {}  {}  {}  {}  {}",
				pad_end(&h.id, id_w),
				pad_end(&h.via, via_w),
				time,
				pad_end(&rooms_of(h), room_w),
				pad_start(&h.pid.to_string(), 6),
				text
			);
		}
	}

	let count = |name: &str| rows.iter().filter(|r| r.result == name).count();
	println!();
	println!(
		"  止めた {} 本 / 止められなかった {} 本 / 残っている {} 本 / 止めていない {} 本",
		count("止めた"),
		count("止められなかった"),
		count("残っている"),
		plan.strays.len()
	);
	if plan.others > 0 {
		println!("  他に {} 本 (他の ID。触っていません)", plan.others);
	}

	let results: Vec<&str> = rows.iter().map(|r| r.result).collect();
	Ok(waiters::unwait_exit_code(&results, plan.strays.len()))
}

/// 一覧を出す
fn print_waiters(all: &[waiters::Found], basis: &Basis, me: &str) {
	// 同じ接続先の分を並べる。ルームは列に出す。1 本が複数を見ていることがある
	let here: Vec<&waiters::Found> = all.iter().filter(|h| h.target.port == Some(basis.port)).collect();
	let elsewhere: Vec<&waiters::Found> = all.iter().filter(|h| h.target.port != Some(basis.port) && !h.target.unknown).collect();
	// 接続先が読めない分。同じ場所とも別の場所とも言えない (i261230-02)
	let (unknown_mine, unknown_others): (Vec<&waiters::Found>, Vec<&waiters::Found>) =
		all.iter().filter(|h| h.target.unknown).partition(|h| h.id == me);

	println!("  {} を見ている待受け", basis.label);
	println!();

	if here.is_empty() {
		println!("  ありません。");
	} else {
		let rooms_of = |h: &waiters::Found| h.target.rooms.join(", ");
		let id_w = here.iter().map(|h| width(&h.id)).chain(std::iter::once(width("ID"))).max().unwrap_or(2);
		let via_w = here.iter().map(|h| width(&h.via)).chain(std::iter::once(width("張り方"))).max().unwrap_or(6);
		let room_w = here
			.iter()
			.map(|h| width(&rooms_of(h)))
			.chain(std::iter::once(width("ルーム")))
			.max()
			.unwrap_or(6);

		println!(
			"  {}  {}  {}  {}  {}  {}",
			pad_end("ID", id_w),
			pad_end("張り方", via_w),
			pad_end("いつから", 8),
			pad_start("経過", 5),
			pad_end("ルーム", room_w),
			pad_start("pid", 6)
		);

		let now = jst::parse_jst(&jst::now_jst()).unwrap_or(0);
		for h in &here {
			// 自分の分に印を付ける。止めてよいのはこれだけである
			let mark = if h.id == me { "*" } else { " " };
			// at は `yyyy-MM-dd HH:mm:ss`。時刻の部分だけを出す
			let time = if h.at.len() > 11 { &h.at[11..] } else { "" };
			println!(
				"{} {}  {}  {}  {}  {}  {}",
				mark,
				pad_end(&h.id, id_w),
				pad_end(&h.via, via_w),
				time,
				pad_start(&waiters::elapsed_of(&h.at, now), 5),
				pad_end(&rooms_of(h), room_w),
				pad_start(&h.pid.to_string(), 6)
			);
		}
	}

	let mine: Vec<&waiters::Found> = here.iter().copied().filter(|h| h.id == me).collect();

	println!();
	println!("  自分 ({}): {} 本 / この場所に {} 本", me, mine.len(), here.len());

	/*
	 * 別の場所を見ている自分の分は、pid まで出す。
	 *
	 * ルームを間違えた待受けは静かに動く。繋がっているので who は「接続中」と
	 * 出すが、この場所の発言は 1 つも届かない。件数だけでは止めようがない。
	 * 他プロジェクトの分は件数だけにする (止めてはいけないため)。
	 */
	let stray: Vec<&&waiters::Found> = elsewhere.iter().filter(|h| h.id == me).collect();
	if !stray.is_empty() {
		let shown: Vec<String> = stray
			.iter()
			.map(|h| format!("pid {} ({} / {})", h.pid, h.target.label, h.target.rooms.join(", ")))
			.collect();
		println!("  自分の分が別の場所に {} 本: {}", stray.len(), shown.join("、"));
	}

	// elsewhere は接続先が違う分だけ。同じ接続先ならルームが違っても表に出ている
	let others = elsewhere.len() - stray.len();
	if others > 0 {
		println!("  他に {} 本 (別の接続先)", others);
	}

	if !unknown_mine.is_empty() {
		let shown: Vec<String> = unknown_mine.iter().map(|h| format!("pid {} ({})", h.pid, h.target.rooms.join(", "))).collect();
		println!("  自分の分で、接続先が読めないものが {} 本: {}", unknown_mine.len(), shown.join("、"));
	}
	if !unknown_others.is_empty() {
		println!("  他に {} 本 (接続先が読めない)", unknown_others.len());
	}

	/*
	 * 覆えているかで見る。本数では見ない。
	 *
	 * 1 本が複数のルームを見られるので、「2 ルームなら 2 本」は成り立たない。
	 * 渡したルームが 1 つでも欠けていれば、そこを名指しして張り方を出す。
	 */
	let (missing, unsure) = waiters::split_missing(&mine, &unknown_mine, &basis.rooms);

	// 残すものと止めてよいものに分ける。選び方は waiters.rs に置いた
	let mine_waiters: Vec<waiters::Waiter> = mine
		.iter()
		.map(|h| waiters::Waiter {
			pid: h.pid,
			rooms: h.target.rooms.clone(),
			at: h.at.clone(),
		})
		.collect();
	let (keep, stop) = waiters::split_redundant(&mine_waiters, &basis.rooms);

	/*
	 * やることは 1 つとは限らない。片方で打ち切ると、もう片方が隠れる。
	 * 「足りない」と「余っている」は同時に起こる。
	 */
	if !missing.is_empty() {
		println!("  {} の待受けがありません。次を張ってください:", missing.join(", "));
		println!(
			"    aichat wait :{}:{} -r {}",
			me,
			basis.where_,
			waiters::rooms_arg(&missing)
		);
	}

	if !unsure.is_empty() {
		// 張れとは言わない。覆えているのかもしれず、言えば二重になる
		let pids: Vec<String> = unknown_mine
			.iter()
			.filter(|h| h.target.rooms.iter().any(|r| unsure.contains(r)))
			.map(|h| h.pid.to_string())
			.collect();
		println!(
			"  {} の待受けがあるかは、pid {} の接続先が読めないので、判断できません。",
			unsure.join(", "),
			pids.join(", ")
		);
	}

	if !stop.is_empty() {
		// 出すのも基準の中だけ。渡していないルームの名前を混ぜない
		let mut rooms: Vec<String> = Vec::new();
		for w in &stop {
			for r in &w.rooms {
				if basis.rooms.contains(r) && !rooms.contains(r) {
					rooms.push(r.clone());
				}
			}
		}
		let stopped: Vec<String> = stop.iter().map(|w| w.pid.to_string()).collect();
		let kept: Vec<String> = keep.iter().map(|w| w.pid.to_string()).collect();
		println!(
			"  {} を二重に張っています。pid {} を止めてください (pid {} を残す)。",
			rooms.join(", "),
			stopped.join(", "),
			kept.join(", ")
		);
	}

	if missing.is_empty() && unsure.is_empty() && stop.is_empty() {
		println!("  すべて覆えています。張る必要はありません。");
	}
}

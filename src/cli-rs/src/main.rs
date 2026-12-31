//! ai-chat-lite の CLI (Rust 版)。
//!
//! node 版 (`src/client/chat.mjs`)・C# 版 (`src/cli-cs/`)と同じ仕事をする。
//! 出力も終了コードも 1 文字ずつ揃える。食い違いは `tests/cli-rs.test.mjs` が落とす。
//!
//! 外部クレートを使わない。JSON も HTTP も標準ライブラリだけで書く。
//! 理由は計画書 p260913-01 にある。

mod args;
mod client;
mod commands;
mod definition;
mod http;
mod id;
mod json;
mod jst;
mod place;
mod proxy;
mod since;
mod usage;
mod waiters;
mod width;
mod winapi;

use args::Args;
use definition::Definition;

/// 終了コード。
///
///   1 … 一般のエラー
///   2 … 使い方の誤り
///   3 … 繋がらない (サーバーの都合。定義の exit_unreachable)
///
/// 3 を分けているのは、呼ぶ側が「自分の書き方が悪い」のか「向こうが止まっている」
/// のかを区別できるようにするため。
const EXIT_USAGE: i32 = 2;

fn main() {
	std::process::exit(run());
}

fn run() -> i32 {
	let def = match Definition::load() {
		Ok(d) => d,
		Err(e) => {
			// 埋め込んだ定義が読めないのは作り方の誤り。使う人にはどうにもできない
			eprintln!("CLI の定義が読めません: {}", e);
			eprintln!("  tools/20_build/build-aichat-rs.mjs で作り直してください");
			return 1;
		}
	};

	let a = Args::from_argv(std::env::args());

	// 廃止したオプションは、コマンドの位置にあっても捕まえる
	for r in &def.removed {
		let long = format!("--{}", r.name);
		let short = r.short.as_ref().map(|s| format!("-{}", s));
		let given = a
			.words()
			.iter()
			.find(|w| **w == long || short.as_ref().map(|s| *w == s).unwrap_or(false));
		if let Some(g) = given {
			eprintln!("{} は廃止されました。", g);
			eprintln!("  {}", r.hint);
			return EXIT_USAGE;
		}
	}

	// 廃止したコマンドは、何も実行せず案内だけを出して終わる。ID も接続先も要らない
	if let Some(r) = a.command().and_then(|c| def.removed_commands.iter().find(|r| r.name == c)) {
		eprintln!("{} は廃止されました。", r.name);
		eprintln!("  {}", r.hint);
		return EXIT_USAGE;
	}

	// 使えない AICHAT_URL は、使い方を出した後に断る (place.why)
	let env_url = std::env::var_os(place::URL_ENV).map(|v| v.to_string_lossy().into_owned());
	let place = match place::decide(&a, &def.flag_words(), env_url.as_deref()) {
		Ok(p) => p,
		Err(e) => {
			eprintln!("{}", e);
			return EXIT_USAGE;
		}
	};

	let room = a.option("room", Some("r")).unwrap_or(&def.default_room).to_string();

	// 名乗る ID はコマンドの直後の位置引数に置く
	let positionals = a.positionals(&def.flag_words());
	let connector_id = positionals
		.first()
		.and_then(|raw| id::unwrap(raw, &def.id_wrap, "コマンドの直後").ok());

	/*
	 * 使い方を出して終わるのは 3 通り。
	 *   コマンドを付けない / -h・--help を付ける / 知らないコマンドを渡す
	 *
	 * 知らないコマンドだけ終了コード 1 にする。書き間違いに気づけるようにするため。
	 */
	let wants_help = a.has_flag("help", Some("h"));
	let command = a.command().unwrap_or("");
	let known = def.command(command).is_some();

	if wants_help || !known {
		print!(
			"{}",
			usage::render(
				&def,
				place.display.as_deref(),
				connector_id.as_deref(),
				&room
			)
		);
		return if !wants_help && !command.is_empty() { 1 } else { 0 };
	}

	/*
	 * 接続先はここで要る。既定値を持たないので、無ければ止める。
	 * サーバーに繋がないコマンド (waiters)だけは先に振り分ける。
	 */
	let offline = def.command(command).map(|c| c.offline).unwrap_or(false);
	if offline {
		// waiters は名乗る ID が要る。サーバーには繋がない
		let me = match require_id(&def, &connector_id, &positionals) {
			Ok(id) => id,
			Err(code) => return code,
		};
		let basis = match basis_of(&def, &place, &room, command) {
			Ok(b) => b,
			Err(code) => return code,
		};

		/*
		 * 数え方は waiters::list_processes が決める。
		 *
		 * Windows では API を直に呼び (20 ms)、失敗したら PowerShell (213 ms)へ
		 * 落ちる。C# 版へ委譲していた段は外した——API が直に呼べるようになり、
		 * 委譲 (274 ms)より速いうえ、隣に C# 版が要らなくなる。
		 */
		let outcome = if command == "unwait" {
			// 止める。0 なのは、最初からいないときと、全部が止まったときだけ
			commands::unwait_cmd(&me, &basis, &def.default_room)
		} else {
			commands::waiters_cmd(&me, &basis, &def.default_room).map(|()| 0)
		};
		return match outcome {
			Ok(code) => code,
			Err(e) => {
				eprintln!("プロセスの一覧を取れませんでした。");
				eprintln!("  {}", e);
				1
			}
		};
	}

	/*
	 * 名乗る ID を先に確かめ、そのあとで接続先を確かめて環境を出す。順序は node 版に合わせる。
	 *
	 * 逆にすると、ID を書き忘れたときに「テスト (:NNNN)」が先に出る。
	 * 案内の頭に別の行が挟まると、読み手は何を直せばよいか探すことになる。
	 */
	const READ_ONLY: [&str; 5] = ["recent", "who", "dump", "archives", "admin"];
	let me = if READ_ONLY.contains(&command) {
		String::new()
	} else {
		match require_id(&def, &connector_id, &positionals) {
			Ok(id) => id,
			Err(code) => return code,
		}
	};

	let base = match &place.base {
		Some(b) => b.clone(),
		None if !place.why.is_empty() => {
			eprintln!("{}", place.why.join("\n"));
			return EXIT_USAGE;
		}
		None => {
			eprintln!("接続先が指定されていません。--port <ポート> か --url <URL> を渡してください。");
			eprintln!("  本番: --port {}。環境変数 {} に URL を設定しておけば、省ける", def.default_port, place::URL_ENV);
			eprintln!("  テスト用: 置き場の server.json の port を使う");
			return EXIT_USAGE;
		}
	};

	let mut cli = client::Client {
		base,
		route: proxy::Route::Direct,
		access_token: a.option("access-token", Some("a")).map(|s| s.to_string()),
		admin_token: None,
		retry_times: def.retry_times(command),
		retry_interval_sec: def.retry_interval_sec,
		proxy_read_sec: def.proxy_read_sec,
	};

	/*
	 * プロキシを通すかを、最初の 1 往復 (announce_env)より前に決める (i261227-0a)。
	 *
	 * 読めない値でも、この PC 宛てと no_proxy に当たる相手には繋がる。
	 * 値は、案内に一切出さない (出力が会話の記録に残るため)。
	 */
	cli.route = match proxy::decide(&cli.base.host, cli.base.port, &proxy::from_env) {
		Ok(route) => route,
		Err(proxy::Refused { name }) => {
			eprintln!("環境変数 {} の値は、プロキシとして使えません。繋がずに終わります。", name);
			eprintln!("  使える形: http://ホスト:ポート か http://ユーザ:パスワード@ホスト:ポート (https:// と socks5:// は使えません)");
			eprintln!("  ユーザとパスワードの記号は、% の符号で書いてください (例: @ は %40、/ は %2F、% は %25)");
			eprintln!("  プロキシを通さない相手は、環境変数 no_proxy に書いてください");
			return EXIT_USAGE;
		}
	};

	// 管理者トークンは暗号の無いまま流れる。プロキシには渡さない
	if cli.route.proxy().is_some() && ["restart", "shutdown", "admin"].contains(&command) {
		eprintln!("{} は、プロキシを通して送れません。送らずに終わります。", command);
		eprintln!("  管理者トークンが、暗号の無いままプロキシを通るためです。");
		eprintln!("  サーバーと同じ PC で、--port <ポート> を付けて実行してください。");
		return 1;
	}

	// サーバーに繋ぐコマンドなら、どちらの環境かを出す
	commands::announce_env(&cli);

	let outcome = match command {
		"who" => commands::who(&cli),
		"recent" => {
			let opts = match recent_opts(&def, &a) {
				Ok(o) => o,
				Err(e) => {
					eprintln!("{}", e);
					return EXIT_USAGE;
				}
			};
			commands::recent(&cli, &room, &opts)
		}
		"say" => {
			// 名乗る ID を除いた次の位置引数が本文
			let body = positionals.get(1).copied().unwrap_or("");
			if body.is_empty() {
				eprintln!(
					"本文を指定してください: say {w}<自分のID>{w} \"本文\" [--to {w}<相手>{w}] [--reply-to <発言番号>]",
					w = def.id_wrap
				);
				// 書き忘れは使い方の誤りなので 2
				return EXIT_USAGE;
			}
			let to = match a.option("to", None) {
				Some(raw) => match id::unwrap(raw, &def.id_wrap, "--to") {
					Ok(v) => Some(v),
					Err(e) => {
						eprintln!("{}", e);
						return EXIT_USAGE;
					}
				},
				None => None,
			};
			let reply_to = match reply_to_ref(&a) {
				Ok(v) => v,
				Err(e) => {
					eprintln!("{}", e);
					return EXIT_USAGE;
				}
			};
			commands::say(&cli, &me, &room, body, to.as_deref(), reply_to)
		}
		"join" => {
			commands::join(&cli, &me, &room, a.option("role", None).unwrap_or("ai"))
		}
		"leave" => {
			commands::leave(&cli, &me, &room)
		}
		"wait" => {
			let (limit_sec, from_default) = match wait_sec(&def, &a) {
				Ok(v) => v,
				Err(e) => {
					eprintln!("{}", e);
					return EXIT_USAGE;
				}
			};
			warn_if_foreground(limit_sec, from_default);
			let opts = commands::WaitOpts {
				limit_sec,
				with_joins: a.has_flag("with-joins", None),
				max_wait_sec: def.max_wait_sec,
				proxy_wait_sec: def.proxy_wait_sec,
				// テスト用サーバーにはアクセストークンが要る。それを渡していれば試験中とみなす
				is_test: cli.access_token.is_some(),
				where_: place.where_.clone(),
			};
			commands::wait(&cli, &me, &room, &opts)
		}
		"archive" => {
			let kind = positionals.get(1).copied().unwrap_or("");
			let raw_id = positionals.get(2).copied().unwrap_or("");
			if kind.is_empty() || raw_id.is_empty() {
				eprintln!("対象を指定してください: archive {w}<自分のID>{w} message|connector|room <対象>", w = def.id_wrap);
				return EXIT_USAGE;
			}
			if !["message", "connector", "room"].contains(&kind) {
				eprintln!("kind は message / connector / room です: {}", kind);
				return EXIT_USAGE;
			}
			// 参加者を片付けるときだけ、対象も参加者の ID なので囲みを剥がす
			let target = if kind == "message" {
					// 発言は msg_id か、今までの番号 (#2031 と 2031)。# は落として、形で確かめる
					match commands::parse_msg_ref(raw_id) {
						Some(commands::MsgRef::Id(id)) => id,
						Some(commands::MsgRef::Seq(n)) => n.to_string(),
						None => {
							eprintln!("archive message の対象には発言番号を渡してください: {}", raw_id);
							eprintln!("  番号は出力の見出しに m261117-0c の形で出ています。");
							return EXIT_USAGE;
						}
					}
				} else if kind == "connector" {
				match id::unwrap(raw_id, &def.id_wrap, "archive connector の対象") {
					Ok(v) => v,
					Err(e) => {
						eprintln!("{}", e);
						return EXIT_USAGE;
					}
				}
			} else {
				raw_id.to_string()
			};
			/*
			 * 既定のルームはサーバー側でも弾くが、ここでも先に弾く。
			 * 下見を出して名前まで打たせてから断るのは、手間をかけさせるだけになる。
			 */
			if kind == "room" && target == def.default_room {
				eprintln!("{} は片付けられません (参加時の行き先です)", def.default_room);
				return EXIT_USAGE;
			}
			match commands::archive(
				&cli,
				&me,
				kind,
				&target,
				a.has_flag("with-messages", None),
				a.option("description", None),
				a.has_flag("yes", None),
			) {
				Ok(0) => Ok(()),
				Ok(code) => return code,
				Err(e) => Err(e),
			}
		}
		"restore" => {
			let raw = positionals.get(1).copied().unwrap_or("");
			let ok = !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit());
			if !ok {
				eprintln!("戻す番号を指定してください: restore {w}<自分のID>{w} <archived_seq>", w = def.id_wrap);
				return EXIT_USAGE;
			}
			commands::restore(&cli, &me, raw.parse().unwrap_or(0))
		}
		"rename" => {
			let kind = positionals.get(1).copied().unwrap_or("");
			let raw_from = positionals.get(2).copied().unwrap_or("");
			let raw_to = positionals.get(3).copied().unwrap_or("");
			if kind != "connector" || raw_from.is_empty() || raw_to.is_empty() {
				eprintln!("対象を指定してください: rename {w}<自分のID>{w} connector {w}<旧>{w} {w}<新>{w}", w = def.id_wrap);
				return EXIT_USAGE;
			}
			let from = match id::unwrap(raw_from, &def.id_wrap, "rename の旧 ID") {
				Ok(v) => v,
				Err(e) => { eprintln!("{}", e); return EXIT_USAGE; }
			};
			let to = match id::unwrap(raw_to, &def.id_wrap, "rename の新しい ID") {
				Ok(v) => v,
				Err(e) => { eprintln!("{}", e); return EXIT_USAGE; }
			};
			if from == to {
				eprintln!("同じ ID には付け替えられません: {}", from);
				return EXIT_USAGE;
			}
			match commands::rename(&cli, &me, &from, &to, a.has_flag("yes", None), a.has_flag("merge", None)) {
				Ok(0) => Ok(()),
				Ok(code) => return code,
				Err(e) => Err(e),
			}
		}
		// 落とす。1 は異常終了として扱われ 10 秒後に起動し直す。0 は止まったまま
		"restart" => {
			if !a.has_flag("yes", None) {
				eprintln!("サーバーを再起動しようとしています。再起動しません。");
				eprintln!("  再起動すると、全プロジェクトの通信が一時的に切断され、待受け中のプロセスが停止します。");
				eprintln!("  待受けを張り直したいだけなら、再起動ではなく unwait と wait を使ってください。");
				eprintln!("  影響を理解し、ユーザーの承認を得た上で本当に再起動する場合は --yes を付けてください。");
				return EXIT_USAGE;
			}
			{
					let cli = match admin_client(&cli, &a) {
						Ok(c) => c,
						Err(code) => return code,
					};
					commands::exit_server(&cli, &me, 1)
				}
		}
		"shutdown" => {
			// 待受けを止めたつもりで打つ取り違えを防ぐため、承知した印を求める。繋ぐ前に断る
			if !a.has_flag("yes", None) {
				eprintln!("サーバーを完全に停止しようとしています。停止しません。");
				eprintln!("  停止すると、Windows サービスから手動で起動し直すまで全プロジェクトが完全に通信不能になります。");
				eprintln!("  待受けを終了したいだけなら、shutdown ではなく unwait を使ってください。");
				eprintln!("  影響を理解し、ユーザーの承認を得た上で本当に停止する場合は --yes を付けてください。");
				return EXIT_USAGE;
			}
			{
					let cli = match admin_client(&cli, &a) {
						Ok(c) => c,
						Err(code) => return code,
					};
					commands::exit_server(&cli, &me, 0)
				}
		}
		// 管理者トークンの発行・一覧・取り消し (i261124-02)。名乗る ID は要らない
		"admin" => {
			let group = positionals.first().copied().unwrap_or("");
			let action = positionals.get(1).copied().unwrap_or("");
			let name = positionals.get(2).copied().unwrap_or("");
			let usage = "  使い方: admin token new <名前> [--remote] [--out <ファイル>] | admin token list | admin token revoke <名前>";
			if group != "token" || !["new", "list", "revoke"].contains(&action) {
				eprintln!("admin の後ろは token new・token list・token revoke のどれかです。");
				eprintln!("{}", usage);
				return EXIT_USAGE;
			}
			if action != "list" && name.is_empty() {
				eprintln!("{} には名前を渡してください。", action);
				eprintln!("{}", usage);
				return EXIT_USAGE;
			}
			let cli = match admin_client(&cli, &a) {
				Ok(c) => c,
				Err(code) => return code,
			};
			commands::admin_token(&cli, action, name, a.has_flag("remote", None), a.option("out", None))
		}
		"archives" => commands::archives(&cli),
		"dump" => {
			// 既定は tmp/messages.jsonl。ROOT からの相対で決める
			let out = match a.option("out", None) {
				Some(p) => std::path::PathBuf::from(p),
				None => std::env::current_dir().unwrap_or_default().join("tmp").join("messages.jsonl"),
			};
			commands::dump(&cli, &out)
		}
		_ => {
			eprintln!("{} はまだ作っていません (Rust 版)", command);
			return EXIT_USAGE;
		}
	};

	match outcome {
		Ok(()) => 0,
		Err(client::CallError::Rejected { status, error, detail }) => {
			eprintln!("エラー ({}): {}", status, error);
			if let Some(d) = detail {
				eprintln!("  {}", d);
			}
			1
		}
		Err(client::CallError::Proxy { status: 407, .. }) => {
			eprintln!("プロキシが認証を求めています (407)。張り直しても直りません。");
			eprintln!("  環境変数 http_proxy の「ユーザ:パスワード@」を確かめてください");
			1
		}
		Err(client::CallError::Proxy { status, check }) => {
			eprintln!("プロキシが応答しました ({})。サーバーの応答ではないので、止まります。", status);
			eprintln!("  環境変数 http_proxy と no_proxy を確かめてください");
			if let Some(check) = check {
				eprintln!("  届いたか分かりません。送り直す前に、{} で確かめてください", check);
			}
			1
		}
		Err(client::CallError::Unsure { status, check }) => {
			match status {
				Some(status) => eprintln!("プロキシが、サーバーの応答を受け取れませんでした ({})。届いたか分かりません。", status),
				None => eprintln!("プロキシから、応答を受け取れませんでした。届いたか分かりません。"),
			}
			eprintln!("  送り直す前に、{} で確かめてください", check);
			1
		}
		Err(client::CallError::Unreachable { reason }) => {
			eprintln!("諦めました: {}", reason);
			if cli.retry_times > 0 {
				eprintln!("  {}繋がりませんでした", cli.describe_retry());
			}
			eprintln!("  サービスが動いているか確認してください");
			eprintln!("  例: deploy\\node-ai-chat-lite-winsw.exe status");
			def.exit_unreachable as i32
		}
	}
}

/// 前後の空白・BOM・CRLF を取る (PowerShell で書くと付く)
fn clean_token(text: &str) -> String {
	text.trim_start_matches('\u{feff}').trim().to_string()
}

/// 接続先が、この PC (localhost・127.0.0.1・[::1]) か
fn is_loopback_host(host: &str) -> bool {
	let h = host.to_ascii_lowercase();
	h == "localhost" || h == "127.0.0.1" || h == "[::1]" || h == "::1"
}

/// 管理者トークンを探す (i261124-02)。
///
/// 順は --admin-token → 環境変数 AICHAT_ADMIN_TOKEN → プロジェクトの根の _secrets/admin.token。
/// ファイルは接続先が同じ PC のときだけ読む (local の値をよそのサーバーへ出さないため)。
/// 根は自分の exe の 1 つ上 (bin/aichat.exe。tmp/aichat-old-*.exe に退避されても同じ)。
/// 現在のフォルダは使わない (他プロジェクトから呼ばれるため)。node 版と同じ順・同じ場所。
fn find_admin_token(a: &Args, base: &client::Base) -> Option<String> {
	if let Some(v) = a.option("admin-token", None) {
		let v = clean_token(v);
		if !v.is_empty() {
			return Some(v);
		}
	}
	if let Ok(v) = std::env::var("AICHAT_ADMIN_TOKEN") {
		let v = clean_token(&v);
		if !v.is_empty() {
			return Some(v);
		}
	}
	if is_loopback_host(&base.host) {
		let file = std::env::current_exe()
			.ok()
			.and_then(|exe| exe.parent().and_then(|p| p.parent()).map(|root| root.join("_secrets").join("admin.token")));
		if let Some(text) = file.and_then(|f| std::fs::read_to_string(f).ok()) {
			let v = clean_token(&text);
			if !v.is_empty() {
				return Some(v);
			}
		}
	}
	None
}

/// 管理者の口を叩くための Client を作る。トークンが無ければ、送らずに終了コード 1 を返す
fn admin_client(cli: &client::Client, a: &Args) -> Result<client::Client, i32> {
	match find_admin_token(a, &cli.base) {
		Some(token) => Ok(client::Client {
			base: cli.base.clone(),
			route: cli.route.clone(),
			access_token: cli.access_token.clone(),
			admin_token: Some(token),
			retry_times: cli.retry_times,
			retry_interval_sec: cli.retry_interval_sec,
			proxy_read_sec: cli.proxy_read_sec,
		}),
		None => {
			eprintln!("管理者トークンが見つかりません。送らずに終わります。");
			eprintln!("  探した場所: --admin-token、環境変数 AICHAT_ADMIN_TOKEN、プロジェクトの _secrets/admin.token");
			if !is_loopback_host(&cli.base.host) {
				eprintln!("  接続先が別の PC なので、_secrets/admin.token は読みません。--admin-token か環境変数で渡してください。");
			}
			Err(1)
		}
	}
}

/// `recent` の絞り込みを引数から組み立てる。
///
/// 期間の起点は 1 つだけにする。複数あると、どれが効いているか読めない。
fn recent_opts(def: &Definition, a: &Args) -> Result<commands::RecentOpts, String> {
	const MS_PER_DAY: i64 = 24 * 60 * 60 * 1000;
	const MS_PER_HOUR: i64 = 60 * 60 * 1000;

	// 起点は --since / --since-day / --since-hour の 3 通り
	let given: Vec<(&str, &str)> = [("since", "since"), ("since-day", "since-day"), ("since-hour", "since-hour")]
		.iter()
		.filter_map(|(long, _)| a.option(long, None).map(|v| (*long, v)))
		.collect();

	if given.len() > 1 {
		let names: Vec<String> = given.iter().map(|(l, _)| format!("--{}", l)).collect();
		return Err(format!(
			"期間の起点は 1 つだけ指定してください: {} が両方あります。",
			names.join(" と ")
		));
	}

	let since = match given.first() {
		None => None,
		Some(("since", raw)) => Some(since::resolve(raw, None).map_err(|e| e.to_string())?),
		Some((long, raw)) => {
			if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
				return Err(format!("--{} には 0 以上の数だけを渡してください: {}", long, raw));
			}
			let n: i64 = raw.parse().map_err(|_| format!("--{} には 0 以上の数だけを渡してください: {}", long, raw))?;
			let unit = if *long == "since-day" { MS_PER_DAY } else { MS_PER_HOUR };
			Some(jst::before(n * unit))
		}
	};

	// --before は --since が決めた値を引き継ぐ。独立に丸めると範囲が壊れる
	let before = match a.option("before", None) {
		Some(raw) => Some(since::resolve(raw, since.as_deref()).map_err(|e| e.to_string())?),
		None => None,
	};

	let find = a.option("find", None).map(|s| s.to_string());
	let from = match a.option("from", None) {
		Some(raw) => Some(id::unwrap_flexible(raw, &def.id_wrap, "--from")?),
		None => None,
	};

	let has_filter = since.is_some() || before.is_some() || find.is_some() || from.is_some();

	/*
	 * 絞り込みを指定したときは既定の上限を 500 にする。-n を明示すればそちらが勝つ。
	 *
	 * 期間や検索で自然に絞られているのに、既定の 20 件で黙って古い方が
	 * 切り捨てられると気づきにくい。
	 */
	let limit = match a.option("n", Some("n")) {
		Some(raw) => raw.parse::<i64>().ok().filter(|n| *n != 0).unwrap_or(20),
		None if has_filter => 500,
		None => 20,
	};

	Ok(commands::RecentOpts { limit, since, before, find, from, has_filter })
}

/// 名乗る ID を要る形で取り出す。無ければ案内を出して終了コードを返す。
///
/// **読むだけのコマンド (recent ・ who ・ dump ・ archives)は名乗らなくてよい。**
/// ここを呼ぶのは書き込み系だけにする。
fn require_id(def: &Definition, resolved: &Option<String>, positionals: &[&str]) -> Result<String, i32> {
	if let Some(id) = resolved {
		return Ok(id.clone());
	}

	let command = std::env::args().nth(1).unwrap_or_default();

	match positionals.first() {
		// 置かれてはいるが、囲みか文字が違う。unwrap の言葉をそのまま出す
		Some(raw) => {
			let where_ = format!("{} の直後", command);
			match id::unwrap(raw, &def.id_wrap, &where_) {
				Ok(id) => Ok(id),
				Err(e) => {
					eprintln!("{}", e);
					Err(2)
				}
			}
		}
		None => {
			// 自分の project フォルダ名を見本に出す
			let here = std::env::current_dir()
				.ok()
				.and_then(|p| p.file_name().map(|s| s.to_string_lossy().into_owned()))
				.unwrap_or_else(|| "project".to_string());

			eprintln!("名乗る ID が指定されていません。");
			eprintln!();
			eprintln!("  {} の直後に、コロンで囲んで置いてください:", command);
			eprintln!("    {} {}{}{}", command, def.id_wrap, here, def.id_wrap);
			eprintln!();
			eprintln!("  自分の project フォルダ名にしておくと、誰の発言か分かりやすくなります。");
			// 2 = 使い方の誤り。囲みの誤り・本文の不足・接続先の不足と揃える
			Err(2)
		}
	}
}

/// `--reply-to` を読む。msg_id (m261117-0c) か、今までの番号 (#2031 と 2031)
fn reply_to_ref(a: &Args) -> Result<Option<commands::MsgRef>, String> {
	let raw = match a.option("reply-to", None) {
		Some(v) => v,
		None => return Ok(None),
	};
	match commands::parse_msg_ref(raw) {
		Some(r) => Ok(Some(r)),
		None => Err(format!(
			"--reply-to には発言番号を渡してください: {}\n  番号は出力の見出しに m261117-0c の形で出ています。",
			raw
		)),
	}
}

/// 最大どれだけ待つかを秒で返す。0 は上限なし。
///
/// 単位ごとに別のオプションを持つ。値だけを見て取り違えないようにするため
/// (`--wait 480` が分か秒かは定義を読まないと分からない)。3 つは排他。
fn wait_sec(def: &Definition, a: &Args) -> Result<(i64, bool), String> {
	let given: Vec<(&str, &str, i64)> = def
		.wait_units
		.iter()
		.filter_map(|u| a.option(&u.long, if u.long == "wait-hour" { Some("w") } else { None })
			.map(|raw| (u.long.as_str(), raw, u.sec)))
		.collect();

	if given.len() > 1 {
		let names: Vec<String> = given.iter().map(|(l, _, _)| format!("--{}", l)).collect();
		return Err(format!(
			"待つ長さは 1 つだけ指定してください: {} が両方あります。",
			names.join(" と ")
		));
	}
	if given.is_empty() {
		return Ok((def.default_wait_sec, true));
	}

	let (long, raw, unit) = given[0];
	if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
		return Err(format!("--{} には 0 以上の数だけを渡してください: {}", long, raw));
	}
	let n: i64 = raw.parse().map_err(|_| format!("--{} には 0 以上の数だけを渡してください: {}", long, raw))?;
	Ok((n * unit, false))
}

/// 前面で長く待つ設定なら、背面で呼ぶよう案内する。
///
/// 打ち切られるのではない。プロセスはそのまま走り続けるが、それまで
/// 呼び出し側が待たされる。
fn warn_if_foreground(limit_sec: i64, from_default: bool) {
	if !commands::should_warn_foreground(limit_sec, from_default) {
		return;
	}
	let label = commands::describe_wait(limit_sec);
	// 括弧は「11 分」を秒に直して見せるためのもの。--wait-sec なら同じ値が 2 度出る
	let detail = if label == format!("{} 秒", limit_sec) {
		label
	} else {
		format!("{} ({} 秒)", label, limit_sec)
	};
	eprintln!("{}待つ設定です。", detail);
	eprintln!("  前面で呼ぶと {} 秒で背面に移されます。プロセスは走り続けますが、", commands::FOREGROUND_SEC);
	eprintln!("  それまでの間、呼び出し側は待たされます。");
	eprintln!("  はじめから run_in_background で呼んでください。");
	eprintln!();
}

/// どこを見ている待受けを数えるかを決める。
///
/// **接続先の既定値を持たない。**引数も `AICHAT_URL` も無ければ止める。他のコマンドと同じ扱いにする。
/// 既定を本番にすると、テストのつもりで数えたものが本番の本数として返る。
/// 「張っているから張らない」と判断して本番の待受けが 1 本も無いまま止まる。
/// 書き込まないだけで、事故の形は同じ。
fn basis_of(
	def: &Definition,
	place: &place::Place,
	room: &str,
	command: &str,
) -> Result<commands::Basis, i32> {
	let b = match &place.base {
		Some(b) => b,
		None if !place.why.is_empty() => {
			eprintln!("{}", place.why.join("\n"));
			return Err(2);
		}
		None => {
			eprintln!("どこを見ている待受けを数えるかが指定されていません。");
			eprintln!();
			eprintln!(
				"  本番: {} {w}<自分のID>{w} -p {} -r {}",
				command,
				def.default_port,
				def.default_room,
				w = def.id_wrap
			);
			eprintln!("  環境変数 {} に URL を設定しておけば、-p は省けます。", place::URL_ENV);
			eprintln!();
			eprintln!("  既定値は持ちません。テストのつもりで数えた本数を本番の本数と読み違えるのを防ぐためです。");
			return Err(2);
		}
	};

	// 案内に出す形。localhost は :ポート、環境変数で決めたときは :ポート (AICHAT_URL) になる
	let label = commands::describe_place(&b.display);

	let rooms = waiters::rooms_from(Some(room), &def.default_room);

	// サーバーに繋がないので、サーバー側の検証を通らない。ここで弾く。
	// シングルクォートで囲んで渡すと、cmd は引用符ごと値に含めてしまい、
	// そのまま割ると不正な文字を含むルーム名が素通りする (node 版と同じ扱い)
	for r in &rooms {
		if !id::is_valid(r) {
			eprintln!("ルーム名に使えない文字が入っています: {}", r);
			eprintln!("  使えるのは英数字・ハイフン・下線・ピリオドだけです。ピリオドは先頭と末尾には置けません。");
			return Err(2);
		}
	}

	Ok(commands::Basis {
		label,
		port: b.port as i64,
		rooms,
		where_: place.where_.clone(),
	})
}

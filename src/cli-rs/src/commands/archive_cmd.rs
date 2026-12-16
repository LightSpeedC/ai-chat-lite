//! 片付け・改名・戻しのコマンドと、確認の入力 (i261216-01 で commands.rs から切り出した)。

use crate::client::{CallError, Client};
use crate::json::Json;
use super::{archive_label, encode_query};

/// 標準入力から 1 行読む。
///
/// **`y` では通さず、対象の名前を打たせる。**勢いで確定させないため。
/// 打ち間違いや別の対象を指していたときに、そこで気づける。
///
/// 【空行と EOF を分ける】
/// どちらも「答えが空」だが、読み手にとっては別の話である。空行は打ち間違い、
/// EOF は入力が来ていない。案内を出し分けるため、**どちらだったかを返す**。
///
/// 戻り値は `(答え, EOF だったか)`。
pub fn read_line(prompt: &str) -> (String, bool) {
	use std::io::Write;
	print!("{}", prompt);
	let _ = std::io::stdout().flush();

	let mut line = String::new();
	match std::io::stdin().read_line(&mut line) {
		// 0 バイトは EOF。閉じていて 1 文字も来なかった
		Ok(0) => (String::new(), true),
		Ok(_) => (line.trim().to_string(), false),
		Err(_) => (String::new(), true),
	}
}

/// 取り返しのつかない操作の前に、対象の名前を打たせる。
///
/// `--yes` があれば聞かない。背面 (run_in_background)から実行するときの唯一の手段で、
/// これが無いと AI は archive ・ rename を使えない。確認を省くので、
/// **打ち間違いは止まらない。**渡した側の責任になる。
///
/// 【中止の理由を書き分ける】
/// 打ち間違えたのか、入力が来なかったのかは、読み手にとって別の話である。
/// 本番では背面から 2 度試して 2 度とも止まり、原因が分からないままになった
/// (課題 i260913-02)。**詰まったその場で渡し方が読めるようにする。**
pub fn confirm_target(yes: bool, target: &str, prompt: &str, command: &str) -> bool {
	if yes {
		return true;
	}

	let (answer, eof) = read_line(prompt);
	if answer == target {
		return true;
	}

	if eof {
		println!("中止しました。標準入力が閉じているため、確認の答えを受け取れませんでした。");
		println!(
			"背面から実行するときは --yes を渡すか、printf '{}\\n' | で答えを渡してください。",
			target
		);
		println!("  例: printf '{}\\n' | aichat {} :<自分の ID>: ...", target, command);
		return false;
	}

	println!("中止しました。");
	false
}

/// 何件片付くかを先に出す。**件数が思っていたより多ければ、そこで気づける**
pub fn print_preview(kind: &str, id: &str, counts: &Json) {
	let num = |key: &str| counts.get(key).and_then(|v| v.as_i64()).unwrap_or(0);
	println!("{} {} を片付けると、次が見えなくなります。", archive_label(kind), id);

	if num("messages") > 0 {
		// 期間が分かると、思っていた範囲と違うことに気づける
		let span = match (
			counts.get("first").and_then(|v| v.as_str()),
			counts.get("last").and_then(|v| v.as_str()),
		) {
			(Some(f), Some(l)) if !f.is_empty() && !l.is_empty() => {
				format!("({} 〜 {})", slice_chars(f, 5, 16), slice_chars(l, 5, 16))
			}
			_ => String::new(),
		};
		println!("  発言       {:>4} 件{}", num("messages"), span);
	}
	if num("cursors") > 0 {
		println!("  読んだ位置 {:>4} 件", num("cursors"));
	}
	if num("connectors") > 0 {
		println!("  参加者     {:>4} 件", num("connectors"));
	}
	println!("archives に記録され、restore で戻せます。");
}

/// 文字の位置で切り出す。**バイトではなく文字**で数える
fn slice_chars(text: &str, from: usize, to: usize) -> String {
	text.chars().skip(from).take(to.saturating_sub(from)).collect()
}

/// 片付ける
pub fn archive(
	client: &Client,
	me: &str,
	kind: &str,
	id: &str,
	with_messages: bool,
	description: Option<&str>,
	yes: bool,
) -> Result<i32, CallError> {
	let query = format!(
		"/api/admin/archive-preview?kind={}&id={}{}",
		encode_query(kind),
		encode_query(id),
		if with_messages { "&with_messages=1" } else { "" }
	);
	let counts = client.call("GET", &query, None, None)?;

	let total = ["messages", "cursors", "connectors"]
		.iter()
		.map(|k| counts.get(k).and_then(|v| v.as_i64()).unwrap_or(0))
		.sum::<i64>();
	if total == 0 {
		eprintln!("片付けるものがありません: {} {}", kind, id);
		return Ok(1);
	}

	print_preview(kind, id, &counts);
	if !confirm_target(
		yes,
		id,
		&format!("本当に片付ける場合は「{}」と入力してください: ", id),
		"archive",
	) {
		return Ok(1);
	}

	let mut fields = vec![
		("kind".to_string(), Json::Str(kind.to_string())),
		("id".to_string(), Json::Str(id.to_string())),
		("with_messages".to_string(), Json::Bool(with_messages)),
	];
	// 説明は省略できる。省くとサーバーが組み立てる
	if let Some(d) = description {
		fields.push(("description".to_string(), Json::Str(d.to_string())));
	}
	fields.push(("connector_id".to_string(), Json::Str(me.to_string())));
	fields.push(("confirm".to_string(), Json::Str(id.to_string())));

	let result = client.call("POST", "/api/admin/archive", Some(&Json::Obj(fields).to_string()), None)?;
	let seq = result.get("archived_seq").and_then(|v| v.as_i64()).unwrap_or(0);
	println!("片付けました (archived_seq {})", seq);
	println!("  {}", result.get("description").and_then(|v| v.as_str()).unwrap_or(""));
	println!("戻すには: restore :{}: {}", me, seq);
	Ok(0)
}

/// 片付けたものをまとめて戻す
pub fn restore(client: &Client, me: &str, seq: i64) -> Result<(), CallError> {
	let body = Json::Obj(vec![
		("archived_seq".to_string(), Json::Num(seq as f64)),
		("connector_id".to_string(), Json::Str(me.to_string())),
	]);
	let result = client.call("POST", "/api/admin/restore", Some(&body.to_string()), None)?;
	println!(
		"archived_seq {} を戻しました ({} 件)",
		result.get("archived_seq").and_then(|v| v.as_i64()).unwrap_or(seq),
		result.get("restored").and_then(|v| v.as_i64()).unwrap_or(0)
	);
	println!("  {}", result.get("description").and_then(|v| v.as_str()).unwrap_or(""));
	Ok(())
}

/// 参加者の ID を付け替える。
///
/// `archive` と同じ形にする。先に件数を出し、旧 ID の入力を求めてから実行する。
/// ID は参加者・読んだ位置・発言 (差出人・宛先・本文の @旧ID)・片付けの記録に
/// 散っており、手で書くと洗い出しから毎回やり直しになる。
///
/// `merge` は `--merge`。新しい ID が既にあれば、そこへまとめる (i261110-02)。
/// 付けなければ、サーバーは使われている ID への付け替えを断る。
pub fn rename(client: &Client, me: &str, from: &str, to: &str, yes: bool, merge: bool) -> Result<i32, CallError> {
	let counts = client.call(
		"GET",
		&format!("/api/admin/rename-preview?from={}", encode_query(from)),
		None,
		None,
	)?;
	let num = |key: &str| counts.get(key).and_then(|v| v.as_i64()).unwrap_or(0);

	if merge {
		println!("参加者 {} を {} に付け替えます。{} が既にあれば、そこへまとめます。", from, to, to);
	} else {
		println!("参加者 {} を {} に付け替えます。", from, to);
	}
	println!("  参加者        {:>4} 件", num("connectors"));
	println!("  読んだ位置    {:>4} 件", num("cursors"));
	println!("  発言 (差出人){:>4} 件", num("messages_from"));
	println!("  発言 (宛先)  {:>4} 件", num("messages_to"));
	println!("  発言 (本文の @{}){:>4} 件", from, num("messages_body"));
	println!("  片付けの記録  {:>4} 件", num("archives") + num("archive_targets"));
	println!("走っている待受けがあると断られます。先に止めてください。");

	if !confirm_target(
		yes,
		from,
		&format!("本当に付け替える場合は「{}」と入力してください: ", from),
		"rename",
	) {
		return Ok(1);
	}

	let mut fields = vec![
		("from".to_string(), Json::Str(from.to_string())),
		("to".to_string(), Json::Str(to.to_string())),
		("connector_id".to_string(), Json::Str(me.to_string())),
		("confirm".to_string(), Json::Str(from.to_string())),
	];
	// node 版と同じく、付けたときだけ送る
	if merge {
		fields.push(("merge".to_string(), Json::Bool(true)));
	}
	let body = Json::Obj(fields);
	let result = client.call("POST", "/api/admin/rename", Some(&body.to_string()), None)?;
	let merged = result.get("merged").and_then(|v| v.as_bool()).unwrap_or(false);

	// 散っている置き場をすべて足す。1 つでも漏れると「直したつもり」になる
	let total: i64 = [
		"connectors",
		"cursors",
		"messages_from",
		"messages_to",
		"messages_body",
		"archives",
		"archive_targets",
	]
	.iter()
	.map(|k| result.get(k).and_then(|v| v.as_i64()).unwrap_or(0))
	.sum();

	println!(
		"{} ({} → {} / {} 件)",
		if merged { "まとめました" } else { "付け替えました" },
		result.get("from").and_then(|v| v.as_str()).unwrap_or(from),
		result.get("to").and_then(|v| v.as_str()).unwrap_or(to),
		total
	);
	println!("  待受けを張り直すときは、新しい ID で張ってください。");
	Ok(0)
}

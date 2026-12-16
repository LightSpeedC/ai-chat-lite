//! commands.rs の単体試験 (i261216-01 で commands.rs から切り出した)。

use super::*;
use crate::json;

fn msg(text: &str) -> Json {
	json::parse(text).unwrap()
}

#[test]
fn 発言は差出人つきで整える() {
	let m = msg(r#"{"room_id":"public","msg_id":"m260913-0c","msg_seq":12,"sent_at":"2026/09/13 10:00:00.000","msg_kind":"say","from_connector_id":"me","msg_body":"本文"}"#);
	assert_eq!(
		format_message(&m),
		"──────── [public] m260913-0c 2026/09/13 10:00:00.000 me\n本文"
	);
}

#[test]
fn 名指しと返信の印を足す() {
	let m = msg(r#"{"room_id":"public","msg_id":"m260913-0c","msg_seq":12,"sent_at":"2026/09/13 10:00:00.000","msg_kind":"say","from_connector_id":"me","to_connector_id":"you","reply_to_msg_seq":5,"reply_to_msg_id":"m260913-05","msg_body":"本文"}"#);
	assert!(format_message(&m).contains("me @you ↳m260913-05"), "{}", format_message(&m));
}

#[test]
fn 返信先の行が無いときは渡された番号をそのまま出す() {
	let m = msg(r#"{"room_id":"public","msg_id":"m260913-0c","msg_seq":12,"sent_at":"2026/09/13 10:00:00.000","msg_kind":"say","from_connector_id":"me","reply_to_msg_seq":999999,"reply_to_msg_id":null,"msg_body":"本文"}"#);
	let out = format_message(&m);
	assert!(out.contains("me ↳999999"), "{}", out);
	assert!(!out.contains('#'), "# が残っている: {}", out);
}

#[test]
fn 発言番号の形を判定する() {
	assert!(is_msg_id("m261117-0c"));
	assert!(is_msg_id("m261117-z000"));
	assert!(is_msg_id("m261117-zz0000"));
	// nn の桁数が、先頭の z の数に合わない (i261117-01)
	for bad in ["m261117-000", "m261117-z00", "m261117-zz00", "m261117-z0000"] {
		assert!(!is_msg_id(bad), "{}", bad);
	}
	for bad in ["", "2031", "#2031", "m26-0c", "m261117-0", "m261117-0l", "M261117-0c", "m261117-0C", "m261117-0c "] {
		assert!(!is_msg_id(bad), "{}", bad);
	}
}

#[test]
fn 発言の指し方は_msg_id_と今までの番号を受ける() {
	assert_eq!(parse_msg_ref("m261117-0c"), Some(MsgRef::Id("m261117-0c".to_string())));
	assert_eq!(parse_msg_ref("#2031"), Some(MsgRef::Seq(2031)));
	assert_eq!(parse_msg_ref("2031"), Some(MsgRef::Seq(2031)));
	for bad in ["", "0", "-1", "あ", "m26-0c", "#"] {
		assert_eq!(parse_msg_ref(bad), None, "{}", bad);
	}
}

#[test]
fn 参加や離脱は差出人を出さない() {
	// 本文だけで意味が通る。「誰が離脱したか」は本文に入っている
	let m = msg(r#"{"room_id":"public","msg_id":"m260913-03","msg_seq":3,"sent_at":"2026/09/13 10:00:00.000","msg_kind":"join","from_connector_id":"me","msg_body":"me が参加しました"}"#);
	assert_eq!(
		format_message(&m),
		"──────── [public] m260913-03 2026/09/13 10:00:00.000\nme が参加しました"
	);
}

#[test]
fn 空の宛先や返信は印を出さない() {
	let m = msg(r#"{"room_id":"public","msg_seq":1,"sent_at":"2026/09/13 10:00:00.000","msg_kind":"say","from_connector_id":"me","to_connector_id":null,"reply_to_msg_seq":null,"msg_body":"x"}"#);
	assert!(!format_message(&m).contains('@'), "宛先が無いのに @ が出た");
	assert!(!format_message(&m).contains('↳'), "返信でないのに ↳ が出た");
}

#[test]
fn 絞り込みが無ければ直近と出す() {
	assert_eq!(describe_filter(None, None, None, None), "直近 ");
}

#[test]
fn 絞り込みを並べる() {
	let text = describe_filter(Some("2026/09/13 10:00:00.000"), None, None, None);
	assert_eq!(text, " 2026/09/13 10:00 以降 ", "日時は分まで");

	let text = describe_filter(
		Some("2026/09/13 10:00:00.000"),
		Some("2026/09/14 10:00:00.000"),
		Some("語"),
		Some("me"),
	);
	assert_eq!(
		text,
		" 2026/09/13 10:00 以降・2026/09/14 10:00 より前・「語」を含む・me からの "
	);
}

#[test]
fn 問い合わせの値を逃がす() {
	assert_eq!(encode_query("public"), "public");
	assert_eq!(encode_query("a b"), "a%20b");
	assert_eq!(encode_query("2026/09/13 10:00:00.000"), "2026%2F09%2F13%2010%3A00%3A00.000");
	// 日本語はバイトごとに逃がす
	assert_eq!(encode_query("あ"), "%E3%81%82");
	// そのまま通ると決まっている文字は触らない
	assert_eq!(encode_query("a-b_c.d~e"), "a-b_c.d~e");
}

#[test]
fn 待つ長さを言葉にする() {
	assert_eq!(describe_wait(0), "上限なし");
	assert_eq!(describe_wait(12 * 3600), "12 時間");
	assert_eq!(describe_wait(11 * 60), "11 分");
	assert_eq!(describe_wait(90), "90 秒");
	assert_eq!(describe_wait(3600), "1 時間", "時間が優先");
	assert_eq!(describe_wait(60), "1 分");
}

#[test]
fn 前面の警告は長く待つときだけ出す() {
	// 既定のままなら出さない。既定は 12 時間なので毎回出て意味がなくなる
	assert!(!should_warn_foreground(12 * 3600, true), "既定");
	// 上限なしも出さない。秒数として比べられない
	assert!(!should_warn_foreground(0, false), "上限なし");
	assert!(!should_warn_foreground(FOREGROUND_SEC, false), "ちょうどは出さない");
	assert!(should_warn_foreground(FOREGROUND_SEC + 1, false), "超えたら出す");
	assert!(should_warn_foreground(11 * 60, false), "11 分");
}

#[test]
fn 読んだ位置を1行にする() {
	// 1 ルームなら数だけ
	let one = json::parse(r#"{"msg_seq":42,"rooms":[{"room_id":"public","msg_seq":42}]}"#).unwrap();
	assert_eq!(describe_positions(&one), "42");

	// 複数なら「ルーム 数」を並べる。1 つの数だとどのルームか分からない
	let many = json::parse(r#"{"rooms":[{"room_id":"public","msg_seq":42},{"room_id":"ai-chat-lite","msg_seq":7}]}"#).unwrap();
	assert_eq!(describe_positions(&many), "public 42 / ai-chat-lite 7");
}

#[test]
fn 新着なしの行に添えるルーム名() {
	// 1 ルームなら空。名前は待受けの開始の行に出ている (i261117-02)
	let one = json::parse(r#"{"msg_seq":42,"rooms":[{"room_id":"public","msg_seq":42}]}"#).unwrap();
	assert_eq!(describe_rooms(&one), "");

	// 複数なら、どのルームを待って新着なしだったかを残す。位置の数は出さない
	let many = json::parse(r#"{"rooms":[{"room_id":"public","msg_seq":42},{"room_id":"ai-chat-lite","msg_seq":7}]}"#).unwrap();
	assert_eq!(describe_rooms(&many), "、ルーム public / ai-chat-lite");

	// 応答に rooms が無くても落ちない
	let none = json::parse(r#"{}"#).unwrap();
	assert_eq!(describe_rooms(&none), "");
}

#[test]
fn 片付けの種別を言葉にする() {
	assert_eq!(archive_label("message"), "発言");
	assert_eq!(archive_label("connector"), "参加者");
	assert_eq!(archive_label("room"), "ルーム");
	// 知らない種別はそのまま出す。伏せるより読める
	assert_eq!(archive_label("知らない種別"), "知らない種別");
}

#[test]
fn 在席の印を選ぶ() {
	assert_eq!(status_mark("online"), "●");
	assert_eq!(status_mark("grace"), "◐");
	assert_eq!(status_mark("offline"), "○");
	// 知らない状態は離席と同じ扱いにする。印が消えるより読める
	assert_eq!(status_mark("知らない状態"), "○");
}

#[test]
fn localhostはポートだけにする() {
	assert_eq!(describe_place("http://localhost:8787"), ":8787");
}

#[test]
fn localhost以外はそのまま出す() {
	assert_eq!(describe_place("http://192.168.0.2:9000"), "http://192.168.0.2:9000");
	assert_eq!(describe_place("http://example.test"), "http://example.test");
}

#[test]
fn ポートでないものが続けばそのまま出す() {
	// http://localhost:8787/path のような形を ":8787/path" にしない
	assert_eq!(describe_place("http://localhost:abc"), "http://localhost:abc");
	assert_eq!(describe_place("http://localhost:"), "http://localhost:");
}

//! プロキシを通すときの試験 (i261227-0a)。
//!
//! 中継をこの中に小さく立てる。繋ぎ直しの間隔を 0 秒、読みの上限を 1 秒にして、
//! 諦めるまで・黙って切れたときを、待たずに確かめる。

use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use super::*;
use crate::proxy::Proxy;

/// 中継の答え方
#[derive(Clone)]
pub enum Answer {
	/// 答えて閉じる
	Text(String),
	/// 答えるが、閉じない
	Keep(String),
	/// 答えずに切る
	Cut,
	/// 答えも切りもしない。黙って切れた接続と同じに見える
	Silent,
	/// 0.6 秒おきに、少しずつ答える
	Slow(Vec<String>),
}

pub fn reply(status: &str, body: &str) -> Answer {
	Answer::Text(format!("HTTP/1.1 {}\r\nContent-Length: {}\r\n\r\n{}", status, body.len(), body))
}

/// 途中で切れた応答 (長さは 500 と書いてあるのに、足りない)
fn broken() -> Answer {
	Answer::Text("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"a\":".to_string())
}

/// 順に答える中継を立てる。使い切ったら、最後の答えを繰り返す。
/// 返すのは、ポートと、届いた要求の 1 行目の並び
pub fn relay(answers: Vec<Answer>) -> (u16, Arc<Mutex<Vec<String>>>) {
	let listener = TcpListener::bind("127.0.0.1:0").unwrap();
	let port = listener.local_addr().unwrap().port();
	let seen = Arc::new(Mutex::new(Vec::new()));
	let log = seen.clone();
	std::thread::spawn(move || {
		let mut kept = Vec::new();
		for (i, sock) in listener.incoming().enumerate() {
			let Ok(mut sock) = sock else { continue };
			let mut raw = Vec::new();
			let mut buf = [0u8; 4096];
			// 本文まで読み切ってから答える。残したまま閉じると、相手に届く前に切れる
			loop {
				let n = sock.read(&mut buf).unwrap_or(0);
				raw.extend_from_slice(&buf[..n]);
				let text = String::from_utf8_lossy(&raw).into_owned();
				let need = text
					.split("\r\n")
					.find_map(|l| l.strip_prefix("Content-Length: "))
					.and_then(|v| v.parse::<usize>().ok())
					.unwrap_or(0);
				let head = text.find("\r\n\r\n").map(|at| text[..at + 4].len());
				if n == 0 || head.is_some_and(|h| raw.len() >= h + need) {
					log.lock().unwrap().push(text.split("\r\n").next().unwrap_or("").to_string());
					break;
				}
			}
			match answers.get(i).or(answers.last()) {
				Some(Answer::Text(t)) => {
					let _ = sock.write_all(t.as_bytes());
				}
				Some(Answer::Keep(t)) => {
					let _ = sock.write_all(t.as_bytes());
					kept.push(sock);
				}
				Some(Answer::Silent) => kept.push(sock),
				Some(Answer::Slow(parts)) => {
					for part in parts {
						std::thread::sleep(Duration::from_millis(600));
						let _ = sock.write_all(part.as_bytes());
					}
				}
				_ => {}
			}
		}
	});
	(port, seen)
}

/// 中継を通す Client。待たずに 2 回だけ繋ぎ直す
pub fn via(port: u16) -> Client {
	Client {
		base: resolve_base(Some("http://server.example:8787"), None).unwrap().unwrap(),
		route: Route::Via(Proxy {
			host: "127.0.0.1".to_string(),
			port,
			auth: None,
		}),
		access_token: None,
		admin_token: None,
		retry_times: 2,
		retry_interval_sec: 0,
		proxy_read_sec: 1,
	}
}

const OK: &str = r#"{"ok":true}"#;
const LIMIT: Option<Duration> = Some(Duration::from_secs(10));

#[test]
fn 中継が相手に繋げないときは決めた回数だけ粘る() {
	for status in ["502 Bad Gateway", "503 Service Unavailable", "504 Gateway Timeout"] {
		let (port, seen) = relay(vec![reply(status, "<html>proxy.example</html>")]);
		match via(port).call("GET", "/api/who", None, LIMIT) {
			Err(CallError::Unreachable { reason }) => {
				assert_eq!(reason, format!("プロキシが相手に繋げません ({})", &status[..3]))
			}
			other => panic!("{}: {:?}", status, other),
		}
		assert_eq!(seen.lock().unwrap().len(), 3, "{}: 始めの 1 回と、繋ぎ直し 2 回", status);
	}
}

#[test]
fn 中継の503の文を理由に出さない() {
	// error が文字列でも、サーバーの文と違えばプロキシの答え。detail にはプロキシの名前が入りうる
	let (port, seen) = relay(vec![reply("503 Service Unavailable", r#"{"error":"upstream","detail":"proxy.example"}"#)]);
	match via(port).call("GET", "/api/who", None, LIMIT) {
		Err(CallError::Unreachable { reason }) => assert_eq!(reason, "プロキシが相手に繋げません (503)"),
		other => panic!("{:?}", other),
	}
	assert_eq!(seen.lock().unwrap().len(), 3);
}

#[test]
fn 中継の後ろのサーバーが戻れば続ける() {
	let (port, seen) = relay(vec![reply("502 Bad Gateway", ""), Answer::Cut, broken(), reply("200 OK", OK)]);
	let mut client = via(port);
	client.retry_times = 3;
	let got = client.call("GET", "/api/poll?wait=50", None, LIMIT).expect("繋ぎ直していない");
	assert_eq!(got.get("ok").and_then(|v| v.as_bool()), Some(true));
	assert_eq!(seen.lock().unwrap()[0], "GET http://server.example:8787/api/poll?wait=50 HTTP/1.1");
}

#[test]
fn 発言は届いたか分からなければ送り直さない() {
	// 届いた後に切れたのかもしれない。送り直すと同じ発言が 2 件になる。
	// 502 も、送った後に相手が切れたときに返る。503 をそのとき返すプロキシもある (Envoy)
	for (answer, want) in [
		(reply("502 Bad Gateway", ""), Some(502)),
		(reply("503 Service Unavailable", ""), Some(503)),
		(reply("504 Gateway Timeout", ""), Some(504)),
		(broken(), None),
		(Answer::Cut, None),
		(Answer::Silent, None),
	] {
		let (port, seen) = relay(vec![answer, reply("200 OK", OK)]);
		match via(port).call("POST", "/api/say", Some("{}"), None) {
			Err(CallError::Unsure { status, check }) => assert_eq!((status, check), (want, "recent")),
			other => panic!("{:?}: {:?}", want, other),
		}
		assert_eq!(seen.lock().unwrap().len(), 1, "{:?}: 送り直した", want);
	}
}

#[test]
fn 届いていないと分かる失敗なら発言も送り直す() {
	// プロキシに繋がる前の失敗。粘ってから、繋がらないと言う
	let mut client = via(1);
	client.retry_times = 1;
	assert!(matches!(client.call("POST", "/api/say", Some("{}"), LIMIT), Err(CallError::Unreachable { .. })));
}

#[test]
fn 確定は何度送っても同じなので送り直す() {
	let (port, seen) = relay(vec![
		reply("502 Bad Gateway", ""),
		reply("503 Service Unavailable", ""),
		reply("504 Gateway Timeout", ""),
		broken(),
		reply("200 OK", OK),
	]);
	let mut client = via(port);
	client.retry_times = 4;
	assert!(client.call("POST", "/api/ack", Some("{}"), LIMIT).is_ok());
	assert_eq!(seen.lock().unwrap().len(), 5);
}

#[test]
fn 中継が断ったら粘らず番号だけを返す() {
	for (status, body) in [
		("407 Proxy Authentication Required", "<html></html>"),
		("407 Proxy Authentication Required", r#"{"error":"proxy.example"}"#),
		("403 Forbidden", "<html></html>"),
		("302 Found", ""),
		("200 OK", "<html></html>"),
	] {
		let (port, seen) = relay(vec![reply(status, body)]);
		match via(port).call("GET", "/api/who", None, LIMIT) {
			Err(CallError::Proxy { status: got, check }) => {
				assert_eq!(got.to_string(), status[..3]);
				assert_eq!(check, None, "読むだけなので、届いたかを確かめる必要は無い");
			}
			other => panic!("{}: {:?}", status, other),
		}
		assert_eq!(seen.lock().unwrap().len(), 1, "{}", status);
	}
}

#[test]
fn 送る要求を断られたら確かめる先を添える() {
	for (path, want) in [
		("/api/say", "recent"),
		("/api/join", "recent"),
		("/api/admin/rename", "recent・who・archives"),
		("/api/admin/archive", "recent・who・archives"),
		("/api/admin/restore", "recent・who・archives"),
	] {
		let (port, _) = relay(vec![reply("403 Forbidden", "<html></html>")]);
		match via(port).call("POST", path, Some("{}"), LIMIT) {
			Err(CallError::Proxy { status: 403, check }) => assert_eq!(check, Some(want), "{}", path),
			other => panic!("{}: {:?}", path, other),
		}
	}
	// 407 は、プロキシが受け取る前に断る。届いていない
	let (port, _) = relay(vec![reply("407 Proxy Authentication Required", "")]);
	assert!(matches!(
		via(port).call("POST", "/api/say", Some("{}"), LIMIT),
		Err(CallError::Proxy { status: 407, check: None })
	));
}

#[test]
fn 中継を通ったサーバーの答えは今までと同じに扱う() {
	let (port, seen) = relay(vec![reply("503 Service Unavailable", r#"{"error":"メンテナンス中です","detail":"入れ替え"}"#)]);
	match via(port).call("POST", "/api/say", Some("{}"), LIMIT) {
		Err(CallError::Unreachable { reason }) => assert_eq!(reason, "メンテナンス中です (入れ替え)"),
		other => panic!("{:?}", other),
	}
	assert_eq!(seen.lock().unwrap().len(), 3);

	let (port, _) = relay(vec![reply("400 Bad Request", r#"{"error":"求め方が違います","detail":"詳しく"}"#)]);
	match via(port).call("GET", "/api/who", None, LIMIT) {
		Err(CallError::Rejected { status, error, detail }) => {
			assert_eq!((status, error.as_str(), detail.as_deref()), (400, "求め方が違います", Some("詳しく")))
		}
		other => panic!("{:?}", other),
	}
}

#[test]
fn 中継が閉じなくても答えが揃えば終わる() {
	let chunked = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n", OK.len(), OK);
	let sized = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}", OK.len(), OK);
	// 途中経過の応答 (1xx)が先に来ても、読み飛ばす
	let interim = format!("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n{}", sized);
	for text in [chunked, sized, interim] {
		let (port, seen) = relay(vec![Answer::Keep(text)]);
		let begun = Instant::now();
		let got = via(port).call("GET", "/api/who", None, LIMIT).expect("終わらない");
		assert_eq!(got.get("ok").and_then(|v| v.as_bool()), Some(true));
		assert!(begun.elapsed() < Duration::from_secs(5), "閉じるのを待っている");
		assert_eq!(seen.lock().unwrap().len(), 1);
	}
}

#[test]
fn 黙って切れた接続は上限で見切って繋ぎ直す() {
	// 長さを渡さない呼び方 (say・who・recent・確定など)でも、上限が付く
	let (port, seen) = relay(vec![Answer::Silent, reply("200 OK", OK)]);
	let begun = Instant::now();
	assert!(via(port).call("GET", "/api/who", None, None).is_ok());
	assert!(begun.elapsed() >= Duration::from_millis(900), "待たずに見切った");
	assert_eq!(seen.lock().unwrap().len(), 2);
}

#[test]
fn 少しずつでも届いていれば切らない() {
	// 上限 (1 秒)は、1 回の読みごと。全体では越えても、流れていれば待つ
	let head = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", OK.len());
	let (a, b) = OK.split_at(4);
	let (port, seen) = relay(vec![Answer::Slow(vec![head, a.to_string(), b.to_string()])]);
	let begun = Instant::now();
	let got = via(port).call("GET", "/api/who", None, None).expect("途中で切った");
	assert_eq!(got.get("ok").and_then(|v| v.as_bool()), Some(true));
	assert!(begun.elapsed() > Duration::from_millis(1500), "上限を越えるまで待つ場面になっていない");
	assert_eq!(seen.lock().unwrap().len(), 1, "切って、やり直した");
}

#[test]
fn 待受けの途中で黙って切れても止まらない() {
	let status = r#"{"first_time":false,"rooms":[]}"#;
	let message = r#"{"room_id":"public","msg_id":"m261227-01","msg_seq":1,"sent_at":"","msg_kind":"say","from_connector_id":"b","msg_body":"x"}"#;
	let polled = format!(r#"{{"messages":[{m}],"pending":[{m}],"rooms":[{{"room_id":"public","since":1}}]}}"#, m = message);
	let (port, seen) = relay(vec![
		Answer::Silent,
		reply("200 OK", status),
		reply("200 OK", &polled),
		Answer::Silent,
		reply("200 OK", OK),
	]);
	let opts = crate::commands::WaitOpts {
		limit_sec: 5,
		with_joins: false,
		max_wait_sec: 240,
		proxy_wait_sec: 50,
		is_test: true,
		where_: String::new(),
	};
	crate::commands::wait(&via(port), "a", "public", &opts).expect("待受けが終わった");
	let kinds: Vec<String> = seen
		.lock()
		.unwrap()
		.iter()
		.map(|l| l.split("/api/").nth(1).unwrap_or("").split(['?', ' ']).next().unwrap_or("").to_string())
		.collect();
	assert_eq!(kinds, ["cursor-status", "cursor-status", "poll", "ack", "ack"]);
}

#[test]
fn 中継に繋がらないときの理由に道を添えて名前は出さない() {
	let mut client = via(1);
	client.retry_times = 0;
	match client.call("GET", "/api/who", None, LIMIT) {
		Err(CallError::Unreachable { reason }) => {
			assert!(reason.starts_with("繋がりません (") && reason.ends_with("、プロキシ経由)"), "{}", reason);
			assert!(!reason.contains("127.0.0.1"), "プロキシの場所が出ている");
		}
		other => panic!("{:?}", other),
	}
}

#[test]
fn 直接繋ぐときの扱いは変えない() {
	let direct = |port: u16| Client {
		base: resolve_base(Some(&format!("http://127.0.0.1:{}", port)), None).unwrap().unwrap(),
		route: Route::Direct,
		..via(port)
	};
	// 502・504 も JSON でない 200 も、今までの読み方のまま
	for (status, number) in [("502 Bad Gateway", 502), ("504 Gateway Timeout", 504)] {
		let (port, seen) = relay(vec![reply(status, "<html></html>")]);
		match direct(port).call("POST", "/api/say", Some("{}"), LIMIT) {
			Err(CallError::Rejected { status, .. }) => assert_eq!(status, number),
			other => panic!("{:?}", other),
		}
		assert_eq!(seen.lock().unwrap()[0], "POST /api/say HTTP/1.1");
	}
	let (port, _) = relay(vec![reply("200 OK", "<html></html>")]);
	assert!(direct(port).call("GET", "/api/who", None, LIMIT).is_ok());
	// 503 は、文を見ずにメンテナンス中と読む
	let (port, _) = relay(vec![reply("503 Service Unavailable", r#"{"error":"理由","detail":"詳しく"}"#)]);
	match direct(port).call("GET", "/api/who", None, LIMIT) {
		Err(CallError::Unreachable { reason }) => assert_eq!(reason, "メンテナンス中です (詳しく)"),
		other => panic!("{:?}", other),
	}
	// 答えずに切れたら、発言でも送り直す
	let (port, seen) = relay(vec![Answer::Cut, reply("200 OK", OK)]);
	assert!(direct(port).call("POST", "/api/say", Some("{}"), LIMIT).is_ok());
	assert_eq!(seen.lock().unwrap().len(), 2);
	// 長さを渡さなければ、上限は付かない (1 秒の上限を越えて待てる)
	let (port, seen) = relay(vec![Answer::Silent]);
	let client = direct(port);
	std::thread::spawn(move || client.call("GET", "/api/who", None, None).map(|_| ()).map_err(|_| ()));
	std::thread::sleep(Duration::from_millis(2500));
	assert_eq!(seen.lock().unwrap().len(), 1, "上限が付いて、繋ぎ直した");
	// 理由の文も変わらない
	let mut lost = direct(1);
	lost.retry_times = 0;
	match lost.call("GET", "/api/who", None, LIMIT) {
		Err(CallError::Unreachable { reason }) => assert_eq!(reason, "繋がりません (connection refused)"),
		other => panic!("{:?}", other),
	}
}

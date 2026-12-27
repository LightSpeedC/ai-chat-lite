//! サーバーを呼ぶ。繋がらないときとメンテナンス中のときは繋ぎ直す。
//!
//! node 版の `call()` ・ C# 版の `Client.cs` と同じ振る舞いにする。
//!
//! **出すのは始めの 1 行と、諦めたときの 1 行だけ。**黙ると固まったように
//! 見えるが、60 回すべて出すと 60 行になる。

use std::time::Duration;

use crate::http::{self, Request};
use crate::json::{self, Json};
use crate::proxy::Route;

/// 接続先。`--url` はホストごと、`--port` は localhost のポートだけを変える
#[derive(Debug, Clone, PartialEq)]
pub struct Base {
	pub host: String,
	pub port: u16,
	/// 案内に出すときの形 (`http://localhost:8787`)
	pub display: String,
}

/// 呼び出しの失敗
#[derive(Debug)]
pub enum CallError {
	/// 繋がらない・メンテナンスのまま諦めた。終了コードは定義の `exit_unreachable`
	Unreachable { reason: String },
	/// サーバーが断った (4xx ・ 5xx)。終了コードは 1
	Rejected { status: u16, error: String, detail: Option<String> },
	/// プロキシが断った。繋ぎ直しても同じ。終了コードは 1
	Proxy { status: u16 },
	/// プロキシへ送ったが、届いたか分からない。送り直すと同じ発言が 2 件になる
	/// ので止まる。終了コードは 1。`status` は、答えずに切れたとき `None`
	Unsure { status: Option<u16> },
}

/// `--url` ・ `--port` から接続先を決める。
///
/// **既定値を持たない。**渡されなければ `Ok(None)` を返し、繋ぐ直前に止める。
/// 既定を本番のポートにすると、テストのつもりで叩いたものが本番に入る。
/// 実際にそれが起きた。
pub fn resolve_base(url: Option<&str>, port: Option<&str>) -> Result<Option<Base>, String> {
	if url.is_some() && port.is_some() {
		return Err("--url と --port は同時に指定できません。どちらか一方にしてください。".to_string());
	}

	if let Some(raw) = url {
		let trimmed = raw.trim_end_matches('/');
		let rest = trimmed
			.strip_prefix("http://")
			.ok_or_else(|| format!("--url は http:// から書いてください: {}", raw))?;

		// ホストとポートに分ける。パスは持たない (API のパスは呼ぶ側が足す)
		let (host, port_text) = match rest.split_once(':') {
			Some((h, p)) => (h, Some(p)),
			None => (rest, None),
		};
		if host.is_empty() {
			return Err(format!("--url にホストがありません: {}", raw));
		}
		let port = match port_text {
			Some(p) => parse_port(p)?,
			None => 80,
		};
		return Ok(Some(Base {
			host: host.to_string(),
			port,
			display: trimmed.to_string(),
		}));
	}

	if let Some(raw) = port {
		let port = parse_port(raw)?;
		return Ok(Some(Base {
			host: "localhost".to_string(),
			port,
			display: format!("http://localhost:{}", port),
		}));
	}

	Ok(None)
}

/// 1 回の呼び出しをどう扱うかの判定
#[derive(Debug, PartialEq)]
pub enum Verdict {
	/// そのまま返してよい
	Done,
	/// 繋ぎ直す。理由は案内に出す
	Retry(String),
	/// サーバーが断った。もう粘らない
	Rejected,
}

/// 応答の状態から、繋ぎ直すかどうかを決める。
///
/// **メンテナンス中 (503)は落ちているのではないので、同じように粘る。**
/// 繋がらないときと同じ扱いにしないと、入れ替えのたびに待受けが落ちる。
pub fn verdict_of(status: u16) -> Verdict {
	match status {
		200..=299 => Verdict::Done,
		503 => Verdict::Retry("メンテナンス中".to_string()),
		_ => Verdict::Rejected,
	}
}

/// プロキシを通した応答が、サーバーの答えの形をしているか。
///
/// サーバーの成功は JSON のオブジェクト、失敗は `error` を文字列で持つオブジェクト。
/// 407・502・504 はこのサーバーが返さないので、中身を見ずにプロキシの答えとする。
pub fn is_server_reply(status: u16, body: Option<&Json>) -> bool {
	match (status, body) {
		(407 | 502 | 504, _) => false,
		(200..=299, Some(Json::Obj(_))) => true,
		(_, Some(body)) => body.get("error").and_then(|v| v.as_str()).is_some(),
		_ => false,
	}
}

/// 2 回送ると、2 件になる要求か。`/api/ack` は同じ位置を確定するだけなので、何度でもよい
fn is_once_only(method: &str, path: &str) -> bool {
	method == "POST" && path != "/api/ack"
}

/// 1 往復の答え
enum Reply {
	/// サーバーの答え。本文が JSON でなければ空のオブジェクト
	Server(u16, Json),
	/// プロキシ自身の答え。番号だけを持ち、本文は持たない (画面に出さないため)
	Proxy(u16),
}

/// サーバーとのやり取りを 1 つにまとめたもの
pub struct Client {
	pub base: Base,
	/// 相手への道。直接か、プロキシを通すか (i261227-0a)
	pub route: Route,
	pub access_token: Option<String>,
	/// 管理者トークン (i261124-02)。管理者の口 (/api/admin/exit・/api/admin/tokens) にだけ付ける
	pub admin_token: Option<String>,
	/// 繋ぎ直す回数。コマンドで変わる
	pub retry_times: i64,
	pub retry_interval_sec: i64,
}

impl Client {
	/// 繋ぎ直しを何秒おきに何回するかを、人が読む形にする
	pub fn describe_retry(&self) -> String {
		let total = self.retry_times * self.retry_interval_sec;
		format!("{} 秒おきに {} 回 (最大 {} 秒)", self.retry_interval_sec, self.retry_times, total)
	}

	/// API を 1 回叩く。繋ぎ直しはしない
	fn call_once(&self, method: &str, path: &str, body: Option<&str>, timeout: Option<Duration>) -> Result<Reply, http::SendError> {
		let mut headers = Vec::new();
		if let Some(token) = &self.access_token {
			headers.push(("X-AiChat-Access-Token".to_string(), token.clone()));
		}
		// ほかの API には付けない (--url で別のサーバーへ出さないため)
		if path.starts_with("/api/admin/exit") || path.starts_with("/api/admin/tokens") {
			if let Some(token) = &self.admin_token {
				headers.push(("X-AiChat-Admin-Token".to_string(), token.clone()));
			}
		}
		let res = http::send(
			&Request {
				method,
				path,
				host: &self.base.host,
				port: self.base.port,
				headers,
				body,
				via: self.route.proxy(),
			},
			timeout,
		)?;

		let parsed = json::parse(&res.body).ok();
		if self.route.proxy().is_some() && !is_server_reply(res.status, parsed.as_ref()) {
			return Ok(Reply::Proxy(res.status));
		}
		Ok(Reply::Server(res.status, parsed.unwrap_or(Json::Obj(vec![]))))
	}

	/// API を叩き、JSON を返す。繋がらないときとメンテナンス中は繋ぎ直す。
	///
	/// `timeout` は読み書きの上限。long-poll では待つ長さより十分に長く取る。
	pub fn call(&self, method: &str, path: &str, body: Option<&str>, timeout: Option<Duration>) -> Result<Json, CallError> {
		let mut announced = false;
		let mut last_reason = String::new();

		for attempt in 0..=self.retry_times {
			if attempt > 0 {
				std::thread::sleep(Duration::from_secs(self.retry_interval_sec as u64));
			}

			let (status, parsed) = match self.call_once(method, path, body, timeout) {
				Ok(Reply::Server(status, parsed)) => (status, parsed),
				Ok(Reply::Proxy(504)) if is_once_only(method, path) => return Err(CallError::Unsure { status: Some(504) }),
				Ok(Reply::Proxy(status @ (502 | 503 | 504))) => {
					last_reason = format!("プロキシが相手に繋げません ({})", status);
					if !announced && self.retry_times > 0 {
						eprintln!("{}: {}", last_reason, self.base.display);
						eprintln!("  {}繋ぎ直します", self.describe_retry());
						announced = true;
					}
					continue;
				}
				Ok(Reply::Proxy(status)) => return Err(CallError::Proxy { status }),
				Err(err) if err.sent && self.route.proxy().is_some() && is_once_only(method, path) => {
					return Err(CallError::Unsure { status: None })
				}
				Err(err) => {
					let note = self.route.note();
					last_reason = format!("繋がりません ({}{})", err.error.kind(), note.map(|n| format!("、{}", n)).unwrap_or_default());
					if !announced && self.retry_times > 0 {
						eprintln!(
							"サーバーに繋がりません: {}{}",
							self.base.display,
							note.map(|n| format!(" ({})", n)).unwrap_or_default()
						);
						eprintln!("  {}繋ぎ直します", self.describe_retry());
						announced = true;
					}
					continue;
				}
			};

			match verdict_of(status) {
				Verdict::Done => return Ok(parsed),
				Verdict::Retry(_) => {
					let detail = parsed
						.get("detail")
						.and_then(|v| v.as_str())
						.unwrap_or("理由の記載なし")
						.to_string();
					last_reason = format!("メンテナンス中です ({})", detail);
					if !announced && self.retry_times > 0 {
						eprintln!("メンテナンス中です: {}", detail);
						eprintln!("  {}繋ぎ直します", self.describe_retry());
						announced = true;
					}
					continue;
				}
				Verdict::Rejected => {
					return Err(CallError::Rejected {
						status,
						error: parsed
							.get("error")
							.and_then(|v| v.as_str())
							.unwrap_or("不明")
							.to_string(),
						detail: parsed.get("detail").and_then(|v| v.as_str()).map(|s| s.to_string()),
					})
				}
			}
		}

		Err(CallError::Unreachable { reason: last_reason })
	}
}

/// ポートを読む。数だけを受け取る
fn parse_port(raw: &str) -> Result<u16, String> {
	if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
		return Err(format!("--port には数だけを渡してください: {}", raw));
	}
	let value: u32 = raw.parse().map_err(|_| format!("--port には数だけを渡してください: {}", raw))?;
	if !(1..=65535).contains(&value) {
		return Err(format!("ポートは 1〜65535 の範囲にしてください: {}", raw));
	}
	Ok(value as u16)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn base(url: Option<&str>, port: Option<&str>) -> Base {
		resolve_base(url, port).unwrap().expect("接続先が決まらなかった")
	}

	#[test]
	fn ポートからlocalhostを組み立てる() {
		let b = base(None, Some("8787"));
		assert_eq!(b.host, "localhost");
		assert_eq!(b.port, 8787);
		assert_eq!(b.display, "http://localhost:8787");
	}

	#[test]
	fn URLをそのまま使う() {
		let b = base(Some("http://192.168.0.2:9000"), None);
		assert_eq!(b.host, "192.168.0.2");
		assert_eq!(b.port, 9000);
		assert_eq!(b.display, "http://192.168.0.2:9000");
	}

	#[test]
	fn URLの末尾のスラッシュを落とす() {
		let b = base(Some("http://localhost:8787/"), None);
		assert_eq!(b.display, "http://localhost:8787");
		let b = base(Some("http://localhost:8787///"), None);
		assert_eq!(b.display, "http://localhost:8787");
	}

	#[test]
	fn URLのポートを省いたら80になる() {
		let b = base(Some("http://localhost"), None);
		assert_eq!(b.port, 80);
	}

	#[test]
	fn 両方渡したら断る() {
		// 黙って片方を優先すると、書いたつもりの側が効かずに気づけない
		let err = resolve_base(Some("http://localhost:1"), Some("2")).unwrap_err();
		assert!(err.contains("同時に指定できません"), "{}", err);
	}

	#[test]
	fn どちらも無ければ決まらない() {
		// 既定を本番のポートにすると、テストのつもりが本番に入る
		assert_eq!(resolve_base(None, None).unwrap(), None);
	}

	#[test]
	fn ポートが数でなければ断る() {
		let err = resolve_base(None, Some("八千")).unwrap_err();
		assert!(err.contains("数だけ"), "{}", err);
		assert!(resolve_base(None, Some("0")).is_err(), "0 は使えない");
		assert!(resolve_base(None, Some("65536")).is_err(), "範囲の外");
		assert!(resolve_base(None, Some("-1")).is_err(), "負の数");
	}

	#[test]
	fn 知らない仕組みのURLを断る() {
		assert!(resolve_base(Some("https://example.com"), None).is_err(), "https は持たない");
		assert!(resolve_base(Some("localhost:8787"), None).is_err(), "http:// が無い");
	}

	#[test]
	fn 成功はそのまま返す() {
		assert_eq!(verdict_of(200), Verdict::Done);
		assert_eq!(verdict_of(201), Verdict::Done);
		assert_eq!(verdict_of(204), Verdict::Done);
	}

	#[test]
	fn メンテナンス中は繋ぎ直す() {
		// 落ちているのではないので、繋がらないときと同じように粘る。
		// 断る扱いにすると、入れ替えのたびに待受けが落ちる
		assert_eq!(verdict_of(503), Verdict::Retry("メンテナンス中".to_string()));
	}

	#[test]
	fn プロキシの答えとサーバーの答えを見分ける() {
		let is_server = |status: u16, body: &str| is_server_reply(status, json::parse(body).ok().as_ref());

		// サーバーの成功は、どれも JSON のオブジェクト
		assert!(is_server(200, r#"{"connectors":[]}"#));
		// 200 でも、HTML (認証の画面など)や、オブジェクトでない JSON は違う
		for body in ["<html></html>", "", "[]", "1", r#""ok""#] {
			assert!(!is_server(200, body), "{}", body);
		}

		// サーバーの失敗は、必ず error を文字列で持つ
		for status in [400, 403, 404, 500, 503] {
			assert!(is_server(status, r#"{"error":"理由"}"#), "{}", status);
			for body in ["<html></html>", "", "{}", r#"{"message":"理由"}"#, r#"{"error":{"code":1}}"#] {
				assert!(!is_server(status, body), "{} {}", status, body);
			}
		}

		// 407・502・504 をこのサーバーは返さない。error があってもプロキシの答え。
		// サーバーの断りと読むと、プロキシの名前の入った文を画面に出してしまう
		for status in [407, 502, 504] {
			assert!(!is_server(status, r#"{"error":"理由"}"#), "{}", status);
		}
	}

	/// 中継の答え方
	#[derive(Clone)]
	enum Answer {
		/// 答えて閉じる
		Text(String),
		/// 答えるが、閉じない
		Keep(String),
		/// 答えずに切る
		Cut,
	}

	fn reply(status: &str, body: &str) -> Answer {
		Answer::Text(format!("HTTP/1.1 {}\r\nContent-Length: {}\r\n\r\n{}", status, body.len(), body))
	}

	/// 途中で切れた応答 (長さは 500 と書いてあるのに、足りない)
	fn broken() -> Answer {
		Answer::Text("HTTP/1.1 200 OK\r\nContent-Length: 500\r\n\r\n{\"a\":".to_string())
	}

	/// 順に答える中継を立てる。使い切ったら、最後の答えを繰り返す。
	/// 返すのは、ポートと、届いた要求の 1 行目の並び
	fn relay(answers: Vec<Answer>) -> (u16, std::sync::Arc<std::sync::Mutex<Vec<String>>>) {
		use std::io::{Read, Write};
		let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
		let port = listener.local_addr().unwrap().port();
		let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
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
					_ => {}
				}
			}
		});
		(port, seen)
	}

	/// 中継を通す Client。待たずに 2 回だけ繋ぎ直す
	fn via(port: u16) -> Client {
		Client {
			base: base(Some("http://server.example:8787"), None),
			route: Route::Via(crate::proxy::Proxy {
				host: "127.0.0.1".to_string(),
				port,
				auth: None,
			}),
			access_token: None,
			admin_token: None,
			retry_times: 2,
			retry_interval_sec: 0,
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
		// 届いた後に切れたのかもしれない。送り直すと同じ発言が 2 件になる
		for (answer, want) in [(reply("504 Gateway Timeout", ""), Some(504)), (broken(), None), (Answer::Cut, None)] {
			let (port, seen) = relay(vec![answer, reply("200 OK", OK)]);
			match via(port).call("POST", "/api/say", Some("{}"), LIMIT) {
				Err(CallError::Unsure { status }) => assert_eq!(status, want),
				other => panic!("{:?}: {:?}", want, other),
			}
			assert_eq!(seen.lock().unwrap().len(), 1, "{:?}: 送り直した", want);
		}
	}

	#[test]
	fn 届いていないと分かる失敗なら発言も送り直す() {
		for status in ["502 Bad Gateway", "503 Service Unavailable"] {
			let (port, seen) = relay(vec![reply(status, ""), reply("200 OK", OK)]);
			assert!(via(port).call("POST", "/api/say", Some("{}"), LIMIT).is_ok(), "{}", status);
			assert_eq!(seen.lock().unwrap().len(), 2, "{}", status);
		}
	}

	#[test]
	fn 確定は何度送っても同じなので送り直す() {
		let (port, seen) = relay(vec![reply("504 Gateway Timeout", ""), broken(), reply("200 OK", OK)]);
		assert!(via(port).call("POST", "/api/ack", Some("{}"), LIMIT).is_ok());
		assert_eq!(seen.lock().unwrap().len(), 3);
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
				Err(CallError::Proxy { status: got }) => assert_eq!(got.to_string(), status[..3]),
				other => panic!("{}: {:?}", status, other),
			}
			assert_eq!(seen.lock().unwrap().len(), 1, "{}", status);
		}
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
		for text in [chunked, sized] {
			let (port, seen) = relay(vec![Answer::Keep(text)]);
			let begun = std::time::Instant::now();
			assert!(via(port).call("GET", "/api/who", None, LIMIT).is_ok());
			assert!(begun.elapsed() < Duration::from_secs(5), "閉じるのを待っている");
			assert_eq!(seen.lock().unwrap().len(), 1);
		}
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
			base: base(Some(&format!("http://127.0.0.1:{}", port)), None),
			route: Route::Direct,
			..via(port)
		};
		// 504 も JSON でない 200 も、今までの読み方のまま
		let (port, seen) = relay(vec![reply("504 Gateway Timeout", "<html></html>")]);
		assert!(matches!(
			direct(port).call("POST", "/api/say", Some("{}"), LIMIT),
			Err(CallError::Rejected { status: 504, .. })
		));
		assert_eq!(seen.lock().unwrap()[0], "POST /api/say HTTP/1.1");
		let (port, _) = relay(vec![reply("200 OK", "<html></html>")]);
		assert!(direct(port).call("GET", "/api/who", None, LIMIT).is_ok());
		// 答えずに切れたら、発言でも送り直す (今までどおり)
		let (port, seen) = relay(vec![Answer::Cut, reply("200 OK", OK)]);
		assert!(direct(port).call("POST", "/api/say", Some("{}"), LIMIT).is_ok());
		assert_eq!(seen.lock().unwrap().len(), 2);
		// 理由の文も変わらない
		let mut lost = direct(1);
		lost.retry_times = 0;
		match lost.call("GET", "/api/who", None, LIMIT) {
			Err(CallError::Unreachable { reason }) => assert_eq!(reason, "繋がりません (connection refused)"),
			other => panic!("{:?}", other),
		}
	}

	#[test]
	fn 断られたら粘らない() {
		// 書き方の誤りは、何度送っても同じ答えが返る
		assert_eq!(verdict_of(400), Verdict::Rejected);
		assert_eq!(verdict_of(403), Verdict::Rejected);
		assert_eq!(verdict_of(404), Verdict::Rejected);
		assert_eq!(verdict_of(500), Verdict::Rejected);
	}

	#[test]
	fn 繋ぎ直しの説明に合計の秒数を出す() {
		let c = Client {
			base: base(None, Some("8787")),
			route: Route::Direct,
			access_token: None,
			admin_token: None,
			retry_times: 6,
			retry_interval_sec: 10,
		};
		let text = c.describe_retry();
		assert!(text.contains("10 秒おき"), "{}", text);
		assert!(text.contains("6 回"), "{}", text);
		assert!(text.contains("60 秒"), "合計を出さないと、どれだけ待つか読めない: {}", text);
	}
}

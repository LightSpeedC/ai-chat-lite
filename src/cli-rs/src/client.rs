//! サーバーを呼ぶ。繋がらないときとメンテナンス中のときは繋ぎ直す。
//!
//! node 版の `call()` ・ C# 版の `Client.cs` と同じ振る舞いにする。
//!
//! **出すのは始めの 1 行と、諦めたときの 1 行だけ。**黙ると固まったように
//! 見えるが、60 回すべて出すと 60 行になる。

use std::time::Duration;

use crate::http::{self, Request};
use crate::json::{self, Json};
use crate::place;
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
	/// プロキシが断った。繋ぎ直しても同じ。終了コードは 1。`check` は、送る要求の
	/// ときだけ入る。届いたかを、どのコマンドで確かめるか
	Proxy { status: u16, check: Option<&'static str> },
	/// プロキシへ送ったが、届いたか分からない。送り直すと同じ発言が 2 件になる
	/// ので止まる。終了コードは 1。`status` は、答えを受け取れなかったとき `None`
	Unsure { status: Option<u16>, check: &'static str },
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

/// サーバーが 503 を返すときの `error`。src/server/maintenance-handler.mjs と同じ文にする。
/// ずれると、プロキシを通したときにメンテナンス中と読めなくなる (tests/client-proxy.test.mjs が見る)
const MAINTENANCE_ERROR: &str = "メンテナンス中です";

/// プロキシを通した応答が、サーバーの答えの形をしているか。
///
/// サーバーの成功は JSON のオブジェクト、失敗は `error` を文字列で持つオブジェクト。
/// 503 はメンテナンス中だけなので、文まで同じかを見る。同じ番号をプロキシも返す。
/// 407・502・504 はこのサーバーが返さないので、中身を見ずにプロキシの答えとする。
pub fn is_server_reply(status: u16, body: Option<&Json>) -> bool {
	let error = body.and_then(|b| b.get("error")).and_then(|v| v.as_str());
	match status {
		407 | 502 | 504 => false,
		200..=299 => matches!(body, Some(Json::Obj(_))),
		503 => error == Some(MAINTENANCE_ERROR),
		_ => error.is_some(),
	}
}

/// 2 回送ると、2 件になる要求か。`/api/ack` は同じ位置を確定するだけなので、何度でもよい
fn is_once_only(method: &str, path: &str) -> bool {
	method == "POST" && path != "/api/ack"
}

/// 届いたか分からないときに、どのコマンドで確かめるか。
/// 名前の変更と書庫の出し入れは、発言の並びだけでは分からない
fn where_to_check(path: &str) -> &'static str {
	match path {
		"/api/admin/rename" | "/api/admin/archive" | "/api/admin/restore" => "recent・who・archives",
		_ => "recent",
	}
}

/// 失敗の理由として出す種類。読みの時間切れは、Linux では WouldBlock で返る。
/// そのまま出すと「operation would block」となり、時間切れだと分からない
fn reason_of(kind: std::io::ErrorKind) -> std::io::ErrorKind {
	match kind {
		std::io::ErrorKind::WouldBlock => std::io::ErrorKind::TimedOut,
		other => other,
	}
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
	/// プロキシを通すときの、1 回の読みの上限 (秒)。呼ぶ側が長さを渡さないときに使う
	pub proxy_read_sec: i64,
}

impl Client {
	/// 繋ぎ直しを何秒おきに何回するかを、人が読む形にする
	pub fn describe_retry(&self) -> String {
		let total = self.retry_times * self.retry_interval_sec;
		format!("{} 秒おきに {} 回 (最大 {} 秒)", self.retry_interval_sec, self.retry_times, total)
	}

	/// サーバーが返した文を画面に出す前に通す。環境変数から取ったホスト名を伏せる
	fn shown(&self, text: &str) -> String {
		if self.base.display == place::env_label(self.base.port) {
			return place::hide_host(text, &self.base.host);
		}
		text.to_string()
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
	/// プロキシを通すときは、渡さなくても上限を付ける。間の接続が黙って切れると、
	/// 答えも失敗も来ないまま止まるため。
	pub fn call(&self, method: &str, path: &str, body: Option<&str>, timeout: Option<Duration>) -> Result<Json, CallError> {
		let proxied = self.route.proxy().is_some();
		let timeout = timeout.or_else(|| proxied.then(|| Duration::from_secs(self.proxy_read_sec as u64)));
		// 送り直せない要求なら、確かめる先
		let check = is_once_only(method, path).then(|| where_to_check(path));
		let mut announced = false;
		let mut last_reason = String::new();

		for attempt in 0..=self.retry_times {
			if attempt > 0 {
				std::thread::sleep(Duration::from_secs(self.retry_interval_sec as u64));
			}

			let (status, parsed) = match (self.call_once(method, path, body, timeout), check) {
				(Ok(Reply::Server(status, parsed)), _) => (status, parsed),
				// どれも、要求を渡した後に相手が切れたときにも返る (503 は Envoy)。渡す前に
				// 断ったのかは番号では分からないので、送り直さない
				(Ok(Reply::Proxy(status @ (502 | 503 | 504))), Some(check)) => return Err(CallError::Unsure { status: Some(status), check }),
				(Ok(Reply::Proxy(status @ (502 | 503 | 504))), _) => {
					last_reason = format!("プロキシが相手に繋げません ({})", status);
					if !announced && self.retry_times > 0 {
						eprintln!("{}: {}", last_reason, self.base.display);
						eprintln!("  {}繋ぎ直します", self.describe_retry());
						announced = true;
					}
					continue;
				}
				// 407 は、プロキシが受け取る前に断っている。届いていないので、確かめる先は要らない
				(Ok(Reply::Proxy(407)), _) => return Err(CallError::Proxy { status: 407, check: None }),
				(Ok(Reply::Proxy(status)), check) => return Err(CallError::Proxy { status, check }),
				(Err(err), Some(check)) if err.sent && proxied => return Err(CallError::Unsure { status: None, check }),
				(Err(err), _) => {
					let note = self.route.note();
					last_reason = format!("繋がりません ({}{})", reason_of(err.error.kind()), note.map(|n| format!("、{}", n)).unwrap_or_default());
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
						.unwrap_or("理由の記載なし");
					let detail = self.shown(detail);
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
						error: self.shown(parsed.get("error").and_then(|v| v.as_str()).unwrap_or("不明")),
						detail: parsed.get("detail").and_then(|v| v.as_str()).map(|s| self.shown(s)),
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
pub mod proxy_tests;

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
		for status in [400, 403, 404, 500] {
			assert!(is_server(status, r#"{"error":"理由"}"#), "{}", status);
			for body in ["<html></html>", "", "{}", r#"{"message":"理由"}"#, r#"{"error":{"code":1}}"#] {
				assert!(!is_server(status, body), "{} {}", status, body);
			}
		}

		// サーバーの 503 はメンテナンス中だけで、文は決まっている。ほかの 503 は
		// プロキシの答え。取り違えると、プロキシの文を画面に出してしまう
		assert!(is_server(503, r#"{"error":"メンテナンス中です","detail":"入れ替え"}"#));
		for body in [r#"{"error":"理由","detail":"詳しく"}"#, r#"{"detail":"メンテナンス中です"}"#, "{}", "<html></html>"] {
			assert!(!is_server(503, body), "{}", body);
		}

		// 407・502・504 をこのサーバーは返さない。error があってもプロキシの答え。
		// サーバーの断りと読むと、プロキシの名前の入った文を画面に出してしまう
		for status in [407, 502, 504] {
			assert!(!is_server(status, r#"{"error":"理由"}"#), "{}", status);
		}
	}

	#[test]
	fn 時間切れの理由はOSが違っても同じ() {
		use std::io::ErrorKind;
		// 読みの時間切れは、Windows では TimedOut、Linux では WouldBlock で返る
		assert_eq!(reason_of(ErrorKind::WouldBlock).to_string(), ErrorKind::TimedOut.to_string());
		for kind in [ErrorKind::TimedOut, ErrorKind::ConnectionRefused, ErrorKind::UnexpectedEof] {
			assert_eq!(reason_of(kind), kind);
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
			proxy_read_sec: 60,
		};
		let text = c.describe_retry();
		assert!(text.contains("10 秒おき"), "{}", text);
		assert!(text.contains("6 回"), "{}", text);
		assert!(text.contains("60 秒"), "合計を出さないと、どれだけ待つか読めない: {}", text);
	}
}

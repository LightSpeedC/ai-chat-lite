//! HTTP/1.1 を手で書く。
//!
//! 外部クレートを使わないので、要求の組み立てと応答の読み取りを自前で持つ。
//! 相手はこのプロジェクトのサーバーだけなので、必要なところに絞る。
//! プロキシを通すとき (i261227-0a)だけ、1 行目・ヘッダ・読み終わりの見分けが変わる。
//! 直接繋ぐときに送るバイト列と読み方は、変えない。
//!
//! **`fetch` の轍は踏まない。**node の `fetch` は Windows で 1 往復ごとに
//! 15 ms ほど待たされる (課題 i260912-02)。ここは生のソケットに書くので、
//! その待ちは入らない。
//!
//! 組み立てと読み取りはソケットから切り離してある。そうしないと、
//! サーバーを立てないと確かめられなくなる。

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

use crate::proxy::Proxy;

/// 受け取った応答
#[derive(Debug, Clone, PartialEq)]
pub struct Response {
	pub status: u16,
	pub body: String,
}

/// 送る要求
pub struct Request<'a> {
	pub method: &'a str,
	/// パスと問い合わせ (`/api/poll?connector_id=...`)
	pub path: &'a str,
	pub host: &'a str,
	pub port: u16,
	/// 追加のヘッダ (名前, 値)
	pub headers: Vec<(String, String)>,
	/// 本文。`None` なら付けない
	pub body: Option<&'a str>,
	/// 通すプロキシ。`None` なら相手へ直接繋ぐ (i261227-0a)
	pub via: Option<&'a Proxy>,
}

/// 要求を 1 つの文字列に組み立てる
pub fn build_request(req: &Request) -> String {
	let mut out = match req.via {
		None => format!("{} {} HTTP/1.1\r\n", req.method, req.path),
		// プロキシには、どこへ繋ぐかを 1 行目で伝える。Host は相手のまま
		Some(_) => format!("{} http://{}:{}{} HTTP/1.1\r\n", req.method, req.host, req.port, req.path),
	};
	out.push_str(&format!("Host: {}:{}\r\n", req.host, req.port));
	if let Some(auth) = req.via.and_then(|p| p.auth.as_deref()) {
		out.push_str(&format!("Proxy-Authorization: {}\r\n", auth));
	}

	// 読み切る形にする。長さの解釈が要らず、実装が短くなる
	out.push_str("Connection: close\r\n");

	for (name, value) in &req.headers {
		out.push_str(&format!("{}: {}\r\n", name, value));
	}

	if let Some(body) = req.body {
		out.push_str("Content-Type: application/json\r\n");
		// 文字数ではなくバイト数。日本語は 1 文字 3 バイトで、文字数だと切れる
		out.push_str(&format!("Content-Length: {}\r\n", body.len()));
		out.push_str("\r\n");
		out.push_str(body);
	} else {
		out.push_str("\r\n");
	}
	out
}

/// 状態の番号・ヘッダ・本文のバイト列に分ける
fn split_head(raw: &[u8]) -> Result<(u16, HashMap<String, String>, &[u8]), String> {
	// ヘッダと本文の境目は空行
	let split = find_subslice(raw, b"\r\n\r\n").ok_or_else(|| "ヘッダが閉じていません".to_string())?;
	// 読むのは番号と長さだけ。ほかのヘッダに読めない文字があっても、捨てずに読む
	let head = String::from_utf8_lossy(&raw[..split]);
	let body_bytes = &raw[split + 4..];

	let mut lines = head.split("\r\n");
	let status_line = lines.next().ok_or_else(|| "状態行がありません".to_string())?;

	// HTTP/1.1 200 OK の真ん中を取る
	let status: u16 = status_line
		.split(' ')
		.nth(1)
		.and_then(|s| s.parse().ok())
		.ok_or_else(|| format!("状態行が読めません: {}", status_line))?;

	let mut headers = HashMap::new();
	for line in lines {
		if let Some((name, value)) = line.split_once(':') {
			headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_string());
		}
	}

	Ok((status, headers, body_bytes))
}

/// 受け取ったバイト列から応答を取り出す
pub fn parse_response(raw: &[u8]) -> Result<Response, String> {
	let (status, headers, body_bytes) = split_head(raw)?;

	// 分割して送られていれば繋ぐ。大小は問わない
	let body = if is_chunked(&headers) {
		decode_chunked(body_bytes)?
	} else if let Some(len) = content_length(&headers) {
		// 長さが分かっていればその分だけ。多く届いていても切る
		body_bytes[..len.min(body_bytes.len())].to_vec()
	} else {
		// 長さが無ければ、閉じるまでが本文
		body_bytes.to_vec()
	};

	Ok(Response {
		status,
		body: String::from_utf8_lossy(&body).into_owned(),
	})
}

/// 分割して送られた本文 (chunked)を繋ぐ
fn decode_chunked(body: &[u8]) -> Result<Vec<u8>, String> {
	let mut out = Vec::new();
	let mut at = 0;

	loop {
		// 終わりの印 (長さ 0)を見ないまま尽きたら、途中で切れている
		if at >= body.len() {
			return Err("分割の終わりが来ていません".to_string());
		}
		let line_end = find_subslice(&body[at..], b"\r\n").ok_or_else(|| "分割の長さが読めません".to_string())?;
		let size_text = std::str::from_utf8(&body[at..at + line_end])
			.map_err(|_| "分割の長さが文字として読めません".to_string())?;

		// 拡張 (size;name=value)が付くことがある。長さだけを見る
		let size_text = size_text.split(';').next().unwrap_or("").trim();

		// 16 進で読む。10 を 10 バイトと読むと途中で切れる
		let size = usize::from_str_radix(size_text, 16)
			.map_err(|_| format!("分割の長さが 16 進ではありません: {}", size_text))?;

		at += line_end + 2;
		if size == 0 {
			return Ok(out);
		}
		// 足すと桁があふれる長さ (ffffffffffffffff など)が来ても落ちないように、引いて比べる
		if size > body.len() - at {
			return Err("分割の本文が途中で切れています".to_string());
		}
		out.extend_from_slice(&body[at..at + size]);

		// 各塊の後ろにも改行が付く
		at += size + 2;
	}
}

/// バイト列の中から並びを探す
fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
	if needle.is_empty() || haystack.len() < needle.len() {
		return None;
	}
	haystack.windows(needle.len()).position(|w| w == needle)
}

/// 往復の失敗。送り終えた後の失敗は、届いているかもしれない
#[derive(Debug)]
pub struct SendError {
	pub error: std::io::Error,
	/// 要求を送り終えていたか
	pub sent: bool,
}

/// 1 往復する。`timeout` は読み書きの上限 (long-poll では長く取る)
pub fn send(req: &Request, timeout: Option<Duration>) -> Result<Response, SendError> {
	let mut stream = open_and_write(req, timeout).map_err(|error| SendError { error, sent: false })?;
	let raw = match req.via {
		None => read_to_close(&mut stream),
		Some(_) => read_to_complete(&mut stream),
	};
	raw.and_then(|raw| parse_response(&raw).map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e)))
		.map_err(|error| SendError { error, sent: true })
}

/// 繋いで、要求を送り終える
fn open_and_write(req: &Request, timeout: Option<Duration>) -> std::io::Result<TcpStream> {
	let mut stream = match req.via {
		None => TcpStream::connect((req.host, req.port))?,
		// 相手の名前は手元で引かない。引くのはプロキシ
		Some(p) => TcpStream::connect((p.host.as_str(), p.port))?,
	};
	stream.set_read_timeout(timeout)?;
	stream.set_write_timeout(timeout)?;
	// 小さな要求を分けて送らない。往復のたびに遅延が乗る
	stream.set_nodelay(true)?;

	stream.write_all(build_request(req).as_bytes())?;
	stream.flush()?;
	Ok(stream)
}

/// 相手が閉じるまで読む
fn read_to_close(stream: &mut impl Read) -> std::io::Result<Vec<u8>> {
	let mut raw = Vec::new();
	stream.read_to_end(&mut raw)?;
	Ok(raw)
}

/// 受け取るヘッダの上限。終わりの空行を送ってこない相手で、いつまでも溜めないため
const MAX_HEAD: usize = 64 * 1024;

/// 応答の終わりまで読む。プロキシを通すときに使う。
///
/// プロキシには、`Connection: close` を送っても閉じないものがある。閉じるのを待つと、
/// 答えが揃っているのに戻らない。逆に、長さに足りないまま閉じられたら失敗にする。
fn read_to_complete(stream: &mut impl Read) -> std::io::Result<Vec<u8>> {
	let mut raw = Vec::new();
	let mut buf = [0u8; 16 * 1024];
	loop {
		skip_interim(&mut raw);
		if is_complete(&raw) {
			break;
		}
		if find_subslice(&raw, b"\r\n\r\n").unwrap_or(raw.len()) > MAX_HEAD {
			return Err(std::io::ErrorKind::InvalidData.into());
		}
		let n = match stream.read(&mut buf) {
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
			other => other?,
		};
		if n == 0 {
			// 長さも分割も書かれていなければ、閉じた所が終わり
			if ends_by_close(&raw) {
				break;
			}
			return Err(std::io::ErrorKind::UnexpectedEof.into());
		}
		raw.extend_from_slice(&buf[..n]);
	}
	Ok(raw)
}

/// 頭にある途中経過の応答 (100 Continue など)を取り除く。本当の応答は、その後ろに来る
fn skip_interim(raw: &mut Vec<u8>) {
	while let Ok((100..=199, _, rest)) = split_head(raw) {
		let head = raw.len() - rest.len();
		raw.drain(..head);
	}
}

/// 応答の終わりまで届いたか。閉じるまで分からない応答は `false`
fn is_complete(raw: &[u8]) -> bool {
	let Ok((status, headers, body)) = split_head(raw) else {
		return false;
	};
	if status == 204 || status == 304 {
		return true;
	}
	if is_chunked(&headers) {
		// 終わりは必ず空行。違うときは、届くたびに頭から繋ぎ直さずに済ませる
		return body.ends_with(b"\r\n\r\n") && decode_chunked(body).is_ok();
	}
	content_length(&headers).is_some_and(|len| body.len() >= len)
}

/// 長さも分割も書かれておらず、相手が閉じた所を終わりとする応答か
fn ends_by_close(raw: &[u8]) -> bool {
	split_head(raw).is_ok_and(|(_, headers, _)| !is_chunked(&headers) && content_length(&headers).is_none())
}

fn is_chunked(headers: &HashMap<String, String>) -> bool {
	header_of(headers, "transfer-encoding")
		.map(|v| v.to_ascii_lowercase().contains("chunked"))
		.unwrap_or(false)
}

fn content_length(headers: &HashMap<String, String>) -> Option<usize> {
	header_of(headers, "content-length").and_then(|v| v.parse::<usize>().ok())
}

/// ヘッダを大小を無視して引く
fn header_of<'a>(headers: &'a HashMap<String, String>, name: &str) -> Option<&'a str> {
	headers.get(&name.to_ascii_lowercase()).map(|s| s.as_str())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn req<'a>(method: &'a str, path: &'a str, body: Option<&'a str>) -> Request<'a> {
		Request {
			method,
			path,
			host: "127.0.0.1",
			port: 8787,
			headers: vec![],
			body,
			via: None,
		}
	}

	fn proxy(auth: Option<&str>) -> Proxy {
		Proxy {
			host: "proxy.example".to_string(),
			port: 3128,
			auth: auth.map(|s| s.to_string()),
		}
	}

	#[test]
	fn プロキシが無ければ1バイトも変わらない() {
		// 直す前に送っていたものを写した (2026-12-27)
		let mut r = req("GET", "/api/who?a=1", None);
		r.headers.push(("X-AiChat-Access-Token".to_string(), "abc".to_string()));
		assert_eq!(
			build_request(&r),
			"GET /api/who?a=1 HTTP/1.1\r\nHost: 127.0.0.1:8787\r\nConnection: close\r\nX-AiChat-Access-Token: abc\r\n\r\n"
		);
	}

	#[test]
	fn プロキシへは絶対URIと認証を送る() {
		let p = proxy(Some("Basic dXNlcjE6cGFzczE="));
		let mut r = req("GET", "/api/who?a=1", None);
		r.host = "server.example";
		r.via = Some(&p);
		let text = build_request(&r);
		let lines: Vec<&str> = text.split("\r\n").collect();
		assert_eq!(lines[0], "GET http://server.example:8787/api/who?a=1 HTTP/1.1");
		// Host は相手のまま。プロキシの名前にすると、サーバー側の確かめに落ちる
		assert_eq!(lines[1], "Host: server.example:8787");
		assert!(lines.contains(&"Proxy-Authorization: Basic dXNlcjE6cGFzczE="));
	}

	#[test]
	fn 認証が無ければ認証のヘッダを付けない() {
		let p = proxy(None);
		let mut r = req("GET", "/api/who", None);
		r.via = Some(&p);
		assert!(!build_request(&r).to_ascii_lowercase().contains("authorization"));
	}

	/// 決めた区切りで少しずつ返す相手。None は割り込み (Interrupted)
	struct Pieces(Vec<Option<Vec<u8>>>);

	impl Read for Pieces {
		fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
			if self.0.is_empty() {
				return Ok(0);
			}
			match self.0.remove(0) {
				Some(bytes) => {
					let n = bytes.len().min(buf.len());
					buf[..n].copy_from_slice(&bytes[..n]);
					if n < bytes.len() {
						self.0.insert(0, Some(bytes[n..].to_vec()));
					}
					Ok(n)
				}
				None => Err(std::io::ErrorKind::Interrupted.into()),
			}
		}
	}

	#[test]
	fn 割り込みが入っても読み続ける() {
		let part = |t: &str| Some(t.as_bytes().to_vec());
		let mut from = Pieces(vec![None, part("HTTP/1.1 200 OK\r\nContent-Le"), None, part("ngth: 2\r\n\r\n{"), None, part("}")]);
		let raw = read_to_complete(&mut from).expect("割り込みで失敗した");
		assert_eq!(parse_response(&raw).unwrap().body, "{}");
	}

	#[test]
	fn 途中経過の応答を読み飛ばす() {
		let last = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}";
		// 1 度に届いても、別々に届いても、同じ
		let whole = format!("HTTP/1.1 100 Continue\r\n\r\nHTTP/1.1 103 Early Hints\r\nLink: x\r\n\r\n{}", last);
		let split = vec![Some(b"HTTP/1.1 100 Continue\r\n\r\n".to_vec()), Some(last.as_bytes().to_vec())];
		for from in [vec![Some(whole.into_bytes())], split] {
			assert_eq!(read_to_complete(&mut Pieces(from)).unwrap(), last.as_bytes());
		}
	}

	#[test]
	fn 終わらないヘッダは64KBで打ち切る() {
		let endless = vec![Some(vec![b'a'; 1000]); 1000];
		let mut from = Pieces(endless);
		assert!(read_to_complete(&mut from).is_err());
		assert!(from.0.len() > 900, "64 KB を越えて読んでいる: 残り {}", from.0.len());
		// 長い本文は打ち切らない
		let body = "x".repeat(200_000);
		let long = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
		assert_eq!(read_to_complete(&mut Pieces(vec![Some(long.clone().into_bytes())])).unwrap().len(), long.len());
	}

	#[test]
	fn 分割の長さが大きすぎても落ちずに理由を返す() {
		for size in ["ffffffffffffffff", "fffffffffffffffe", "7fffffffffffffff"] {
			let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{}\r\n{{}}\r\n0\r\n\r\n", size);
			assert!(parse_response(raw.as_bytes()).is_err(), "{}", size);
			assert!(!is_complete(raw.as_bytes()), "{}", size);
		}
		// 最後の塊の後ろの改行が欠けていても、落ちない
		assert!(parse_response(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}").is_err());
	}

	#[test]
	fn 応答の終わりまで届いたかが分かる() {
		// 閉じないプロキシがあるので、閉じるのを待たずに終わりを見分ける
		let done: [&[u8]; 4] = [
			b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}",
			b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n",
			b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n0\r\n\r\n",
			b"HTTP/1.1 204 No Content\r\n\r\n",
		];
		for raw in done {
			assert!(is_complete(raw), "終わっているのに待つ: {}", String::from_utf8_lossy(raw));
		}
		let yet: [&[u8]; 6] = [
			b"",
			b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n",
			b"HTTP/1.1 200 OK\r\nContent-Length: 20\r\n\r\n{}",
			b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n",
			// 本文の中の空行を、終わりと取り違えない
			b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n8\r\n{}\r\n\r\n",
			// 長さが書かれていなければ、閉じるまで分からない
			b"HTTP/1.1 200 OK\r\n\r\n{}",
		];
		for raw in yet {
			assert!(!is_complete(raw), "途中なのに終わりと読む: {}", String::from_utf8_lossy(raw));
		}
	}

	#[test]
	fn 要求の1行目と必須のヘッダが入る() {
		let text = build_request(&req("GET", "/api/who", None));
		let lines: Vec<&str> = text.split("\r\n").collect();
		assert_eq!(lines[0], "GET /api/who HTTP/1.1");
		assert!(text.contains("Host: 127.0.0.1:8787"), "Host が無い: {}", text);
		// 読み切る形にする。長さの解釈が要らず、実装が短くなる
		assert!(text.contains("Connection: close"), "Connection が無い: {}", text);
		// ヘッダの終わりは空行 1 つ
		assert!(text.ends_with("\r\n\r\n"), "空行で終わっていない");
	}

	#[test]
	fn 本文があれば長さと型を付ける() {
		let text = build_request(&req("POST", "/api/say", Some(r#"{"a":1}"#)));
		assert!(text.contains("Content-Type: application/json"), "型が無い: {}", text);
		assert!(text.contains("Content-Length: 7"), "長さが無い: {}", text);
		assert!(text.ends_with(r#"{"a":1}"#), "本文が末尾に無い");
	}

	#[test]
	fn 本文の長さはバイトで数える() {
		// 日本語は 1 文字 3 バイト。文字数で数えると足りずに切れる。
		// {"a":"あ"} は 9 文字だが、あ が 3 バイトなので 11 バイトになる
		let body = r#"{"a":"あ"}"#;
		assert_eq!(body.chars().count(), 9, "文字数");
		assert_eq!(body.len(), 11, "バイト数");
		let text = build_request(&req("POST", "/api/say", Some(body)));
		assert!(text.contains("Content-Length: 11"), "バイト数で数えていない: {}", text);
	}

	#[test]
	fn 本文が無ければ長さを付けない() {
		let text = build_request(&req("GET", "/api/who", None));
		assert!(!text.contains("Content-Length"), "GET に長さが付いている");
	}

	#[test]
	fn 追加のヘッダを載せる() {
		let mut r = req("GET", "/api/who", None);
		r.headers.push(("X-AiChat-Access-Token".to_string(), "abc".to_string()));
		let text = build_request(&r);
		assert!(text.contains("X-AiChat-Access-Token: abc"), "{}", text);
	}

	#[test]
	fn 長さつきの応答を読む() {
		let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 7\r\n\r\n{\"a\":1}";
		let res = parse_response(raw).unwrap();
		assert_eq!(res.status, 200);
		assert_eq!(res.body, r#"{"a":1}"#);
	}

	#[test]
	fn 長さが無ければ最後まで読む() {
		// Connection: close で返ってくる形
		let raw = b"HTTP/1.1 200 OK\r\n\r\n{\"a\":1}";
		let res = parse_response(raw).unwrap();
		assert_eq!(res.body, r#"{"a":1}"#);
	}

	#[test]
	fn 分割された本文を繋ぐ() {
		let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"\r\n3\r\n:1}\r\n0\r\n\r\n";
		let res = parse_response(raw).unwrap();
		assert_eq!(res.body, r#"{"a":1}"#);
	}

	#[test]
	fn ヘッダの大小を問わない() {
		let raw = b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}";
		assert_eq!(parse_response(raw).unwrap().body, "{}");

		let raw = b"HTTP/1.1 200 OK\r\nTRANSFER-ENCODING: CHUNKED\r\n\r\n2\r\n{}\r\n0\r\n\r\n";
		assert_eq!(parse_response(raw).unwrap().body, "{}");
	}

	#[test]
	fn エラーの状態も読む() {
		let raw = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 2\r\n\r\n{}";
		let res = parse_response(raw).unwrap();
		assert_eq!(res.status, 503);
	}

	#[test]
	fn 日本語の本文を読める() {
		let body = r#"{"msg_body":"こんにちは"}"#;
		let raw = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{}", body.len(), body);
		let res = parse_response(raw.as_bytes()).unwrap();
		assert_eq!(res.body, body);
	}

	#[test]
	fn ヘッダに読めない文字があっても答えを読む() {
		// 決まりの上では、ヘッダに UTF-8 でないバイトも入る。読むのは番号と長さだけ
		let odd = b"HTTP/1.1 502 \x92\x86\r\nVia: caf\xe9\r\nContent-Length: 2\r\n\r\n{}more";
		assert_eq!(parse_response(odd).unwrap(), Response { status: 502, body: "{}".to_string() });
		assert!(is_complete(odd));

		// 直接繋ぐときも同じ所で読む。このサーバーが返す普通の応答は、今までどおり
		let body = r#"{"msg_body":"こんにちは"}"#;
		let usual = format!(
			"HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nDate: Sun, 27 Dec 2026 00:00:00 GMT\r\nConnection: close\r\n\r\n{}",
			body.len(),
			body
		);
		let (status, headers, rest) = split_head(usual.as_bytes()).unwrap();
		assert_eq!((status, headers.len(), rest), (200, 4, body.as_bytes()));
		assert_eq!(headers["content-type"], "application/json; charset=utf-8");
		assert_eq!(parse_response(usual.as_bytes()).unwrap(), Response { status: 200, body: body.to_string() });
	}

	#[test]
	fn 本文が空でも読める() {
		let raw = b"HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n";
		let res = parse_response(raw).unwrap();
		assert_eq!(res.status, 204);
		assert_eq!(res.body, "");
	}

	#[test]
	fn 壊れた応答は理由を返す() {
		assert!(parse_response(b"").is_err(), "空");
		assert!(parse_response(b"HTTP/1.1 200 OK").is_err(), "ヘッダが閉じていない");
		assert!(parse_response("ぐちゃぐちゃ\r\n\r\n".as_bytes()).is_err(), "状態行が読めない");
	}

	#[test]
	fn 分割の終わりが無ければ理由を返す() {
		let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\n{\"a\"";
		assert!(parse_response(raw).is_err());
	}

	#[test]
	fn 分割の長さを16進で読む() {
		// 10 は 16 進なので 16 バイト。10 バイトと読むと途中で切れる
		let chunk = "0123456789abcdef";
		let raw = format!("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n10\r\n{}\r\n0\r\n\r\n", chunk);
		assert_eq!(parse_response(raw.as_bytes()).unwrap().body, chunk);
	}
}

//! 接続先を決める (i261230-02)。
//!
//! 引数 (`--port` ・ `--url`) があれば引数だけを見る。無いときだけ、環境変数
//! `AICHAT_URL` を使う (決定 100-A)。どちらも無ければ決めない。既定値は持たない。
//!
//! 次のときは `AICHAT_URL` を使わない。試験のつもりが本番に入る事故を戻さないため。
//!
//!   - `--access-token` がある (101-A)。あるサーバー用のトークンを、別のサーバーへ送らない
//!   - restart ・ shutdown ・ admin (102-A)。どのサーバーかを毎回書く
//!   - `--port` ・ `--url` を書いたのに、値が取れない
//!   - ほかのオプションの値が、接続先やトークンのオプションになっている (`-r $room -p 1234` の
//!     `$room` が空で、引数ごと消えた形)。書いたつもりの `-p` や `-a` を見落とす
//!
//! 環境変数の値はホスト名を含むので、画面にはポートだけを出す。
//!
//! node 版 (`src/client/chat-place.mjs`)と同じ判断・同じ文にする。値の読み方は、同じ表
//! (`tests/helpers/aichat-url-cases.json`)を両方の試験で流して守る。

use crate::args::Args;
use crate::client::{self, Base};

/// 環境変数の名前
pub const URL_ENV: &str = "AICHAT_URL";

/// `AICHAT_URL` を使わず、接続先の引数を必須にするコマンド (102-A)
const NEEDS_ARG: [&str; 3] = ["restart", "shutdown", "admin"];

/// 値を好きに書けるオプション。`--find -p` は、-p という語を探しているだけである
const FREE_TEXT: [&str; 2] = ["--find", "--description"];

/// 接続先かアクセストークンのオプションに見える語か
fn is_place_word(word: &str) -> bool {
	["--port", "--url", "--access-token", "-p", "-u", "-a"].contains(&word.split('=').next().unwrap_or(""))
}

/// `AICHAT_URL` の値の読み取り
#[derive(Debug, PartialEq)]
pub enum EnvUrl {
	None,
	Bad,
	Ok { host: String, port: u16 },
}

/// 値を読む。使える形は `http://ホスト` と `http://ホスト:ポート` だけ
pub fn read_env_url(raw: &str) -> EnvUrl {
	let value = raw.trim();
	if value.is_empty() {
		return EnvUrl::None;
	}
	let rest = match value.strip_prefix("http://") {
		Some(r) => r.trim_end_matches('/'),
		None => return EnvUrl::Bad,
	};
	let (host, port) = match rest.split_once(':') {
		Some((h, p)) => (h, p),
		None => (rest, "80"),
	};
	let host_ok = !host.is_empty() && host.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
	let port_ok = (1..=5).contains(&port.len()) && port.bytes().all(|b| b.is_ascii_digit());
	match port.parse::<u16>() {
		Ok(port) if host_ok && port_ok && port > 0 => EnvUrl::Ok { host: host.to_string(), port },
		_ => EnvUrl::Bad,
	}
}

/// `--url` の値からポートを読む。省いてあれば、その仕組みの既定 (http は 80)。
///
/// 別々に読むと、同じ URL なのに番号が割れて、自分の待受けが無いように見える。
pub fn port_of_url(url: &str) -> i64 {
	let (scheme, rest) = url.split_once("://").unwrap_or(("", url));
	let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
	let written = authority
		.rsplit_once(':')
		.filter(|(_, p)| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
		.and_then(|(_, p)| p.parse().ok());
	written.unwrap_or(if scheme.eq_ignore_ascii_case("https") { 443 } else { 80 })
}

/// 環境変数から取った接続先の、画面に出す形。ホスト名は出さない
pub fn env_label(port: u16) -> String {
	format!(":{} ({})", port, URL_ENV)
}

/// サーバーが返した文から、`AICHAT_URL` のホスト名を伏せる。大文字と小文字は区別しない。
///
/// サーバーは、許していない Host を断るとき、その値を文に入れて返す。
pub fn hide_host(text: &str, host: &str) -> String {
	let is_name = |b: Option<&u8>| b.is_some_and(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-');
	let (bytes, len) = (text.as_bytes(), host.len());
	let mut out = String::new();
	let mut from = 0;
	let mut at = 0;
	while len > 0 && at + len <= bytes.len() {
		// host は ASCII だけなので、当たった前後は文字の境目になる
		let hit = bytes[at..at + len].eq_ignore_ascii_case(host.as_bytes())
			&& !is_name(at.checked_sub(1).and_then(|i| bytes.get(i)))
			&& !is_name(bytes.get(at + len));
		if hit {
			out.push_str(&text[from..at]);
			out.push_str(&format!("({} のホスト)", URL_ENV));
			at += len;
			from = at;
		} else {
			at += 1;
		}
	}
	out.push_str(&text[from..]);
	out
}

/// 決めた接続先
#[derive(Debug, Default)]
pub struct Place {
	/// 繋ぐ先。決まらなければ `None`
	pub base: Option<Base>,
	/// 使い方に出す形。決まらず、出すことも無ければ `None`
	pub display: Option<String>,
	/// 見本のコマンドに足す接続先。先頭に空白を含む (` -p 8787`)。環境変数のときは空
	pub where_: String,
	/// 環境変数はあるが使えない・使わない理由。何も指定が無いだけなら空
	pub why: Vec<String>,
}

/// 接続先を決める。引数の書き方の誤りは `Err` で返し、呼ぶ側がすぐ止める。
///
/// `why` は `--help` では使わない。使い方は、接続先が決まらなくても出せるようにする。
pub fn decide(a: &Args, flags: &[String], env: Option<&str>) -> Result<Place, String> {
	let port = a.option("port", Some("p"));
	let url = a.option("url", Some("u"));
	let token = a.option("access-token", Some("a"));
	let pairs = a.option_pairs(flags);
	let words: Vec<&str> = pairs.iter().map(|(word, _)| *word).collect();

	for (long, short, value) in [("--port", "-p", port), ("--url", "-u", url), ("--access-token", "-a", Some("見ない"))] {
		for flag in [long, short] {
			if words.iter().any(|w| w.strip_prefix(flag).is_some_and(|rest| rest.starts_with('='))) {
				return Err(format!("{}= の形は使えません。{} の後ろを空白で区切って、値を書いてください。", flag, flag));
			}
			if words.contains(&flag) && value.unwrap_or("").is_empty() {
				return Err(format!("{} に値がありません。", flag));
			}
		}
	}

	if let Some(base) = client::resolve_base(url, port)? {
		let where_ = match (port, url) {
			(Some(p), _) => format!(" -p {}", p),
			(_, u) => format!(" -u {}", u.unwrap_or("")),
		};
		return Ok(Place { display: Some(base.display.clone()), base: Some(base), where_, ..Place::default() });
	}

	let undecided = |why: &[String], display: Option<String>| Ok(Place { why: why.to_vec(), display, ..Place::default() });

	if let Some((word, _)) = pairs.iter().find(|(word, value)| !FREE_TEXT.contains(word) && is_place_word(value.unwrap_or(""))) {
		return Err(format!("{} に値がありません。", word));
	}

	// 変数が無くても、先に見る。後にすると、使えない AICHAT_URL の設定を勧めてしまう
	if token.is_some() || words.contains(&"--access-token") || words.contains(&"-a") {
		return undecided(
			&[
				"接続先が指定されていません。--access-token を渡すときは、--port <ポート> か --url <URL> も渡してください。".to_string(),
				format!("  環境変数 {} は使いません。あるサーバー用のトークンを、別のサーバーへ送らないためです。", URL_ENV),
			],
			None,
		);
	}
	let command = a.command().unwrap_or("");
	if NEEDS_ARG.contains(&command) {
		return undecided(
			&[
				format!("接続先が指定されていません。{} には、--port <ポート> か --url <URL> を渡してください。", command),
				format!("  環境変数 {} は使いません。全プロジェクトに影響する操作なので、どのサーバーかを毎回書きます。", URL_ENV),
			],
			None,
		);
	}
	match read_env_url(env.unwrap_or("")) {
		EnvUrl::None => Ok(Place::default()),
		EnvUrl::Ok { host, port } => {
			let label = env_label(port);
			Ok(Place {
				base: Some(Base { host, port, display: label.clone() }),
				display: Some(label),
				..Place::default()
			})
		}
		EnvUrl::Bad => undecided(
			&[
				format!("環境変数 {} の値は、接続先として使えません。繋がずに終わります。", URL_ENV),
				"  使える形: http://ホスト か http://ホスト:ポート (https:// はまだ使えません)".to_string(),
			],
			Some(format!("({} の値が使えません)", URL_ENV)),
		),
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::json::{self, Json};

	/// node 版と同じ表。片方だけに足さない
	fn cases(section: &str, least: usize) -> Vec<Json> {
		let table = json::parse(include_str!("../../../tests/helpers/aichat-url-cases.json")).expect("表が読めない");
		let list = table.get(section).and_then(|v| v.as_arr()).expect("表に節が無い").to_vec();
		// 0 件のまま「全部通った」にしない
		assert!(list.len() >= least, "{} が {} 件しかない", section, list.len());
		list
	}

	fn text<'a>(case: &'a Json, key: &str) -> &'a str {
		case.get(key).and_then(|v| v.as_str()).unwrap_or_else(|| panic!("{} が無い", key))
	}

	#[test]
	fn 環境変数の値の読み方が表のとおり() {
		for case in cases("value", 15) {
			let want = match case.get("want").and_then(|v| v.as_str()) {
				Some("none") => EnvUrl::None,
				Some("refuse") => EnvUrl::Bad,
				_ => EnvUrl::Ok {
					host: text(&case, "host").to_string(),
					port: case.get("want").and_then(|v| v.as_i64()).expect("want が無い") as u16,
				},
			};
			assert_eq!(read_env_url(text(&case, "value")), want, "{}", text(&case, "why"));
		}
	}

	#[test]
	fn ホスト名を伏せる() {
		assert_eq!(hide_host("断る: Server.Example:80 と server.example。", "server.example"), "断る: (AICHAT_URL のホスト):80 と (AICHAT_URL のホスト)。");
		assert_eq!(hide_host("webserver と server-2 と serverx", "server"), "webserver と server-2 と serverx", "名前の一部には当たらない");
		assert_eq!(hide_host("", "server"), "");
	}

	#[test]
	fn urlから読むポートが表のとおり() {
		for case in cases("place", 5) {
			assert_eq!(Some(port_of_url(text(&case, "url"))), case.get("want").and_then(|v| v.as_i64()), "{}", text(&case, "url"));
		}
	}
}

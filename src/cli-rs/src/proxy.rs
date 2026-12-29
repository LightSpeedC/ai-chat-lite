//! HTTP プロキシを通すかどうかを決める (i261227-0a)。
//!
//! VM の中には、相手へ直接は届かず、環境変数 `http_proxy` の示すプロキシを
//! 通さないと外へ出られないものがある。
//!
//! **判断は node 版 (`src/client/chat-proxy.mjs`)と同じにする。**片方だけ違うと、
//! 同じ PC で片方の CLI だけが繋がらない。同じ表 (`tests/helpers/proxy-cases.json`)を
//! 両方の試験で使って確かめる。
//!
//! **プロキシの URL・ホスト名・認証の値は、どこにも出さない。**出力は AI との会話の
//! 記録に残るため、出した時点で漏れたことになる。だから `Proxy` は `Debug` でも中身を
//! 見せず、断るときの理由にも値を入れない。
//!
//! 環境変数は引数の関数で受ける。試験で差し替えられるようにするためで、
//! この PC の変数を書き換えずに済む。

use std::fmt;

/// 通すプロキシ
#[derive(Clone, PartialEq)]
pub struct Proxy {
	/// 繋ぐホスト。IPv6 の囲み `[ ]` は外してある
	pub host: String,
	pub port: u16,
	/// `Proxy-Authorization` に入れる値。URL に認証が無ければ `None`
	pub auth: Option<String>,
}

/// 相手への道
#[derive(Debug, Clone, PartialEq)]
pub enum Route {
	/// 直接繋ぐ。この PC 宛てか、変数が無い
	Direct,
	/// 変数はあるが、`no_proxy` に当たるので直接繋ぐ
	NoProxy,
	/// プロキシを通す
	Via(Proxy),
}

impl Route {
	/// 通すプロキシ。直接なら `None`
	pub fn proxy(&self) -> Option<&Proxy> {
		match self {
			Route::Via(p) => Some(p),
			_ => None,
		}
	}

	/// 繋がらないときの案内に添える言葉。足すものが無ければ `None`
	pub fn note(&self) -> Option<&'static str> {
		match self {
			Route::Direct => None,
			Route::NoProxy => Some("no_proxy に当たるので直接"),
			Route::Via(_) => Some("プロキシ経由"),
		}
	}
}

impl fmt::Debug for Proxy {
	/// 中身を見せない。`{:?}` で書いた所から漏れるのを防ぐ
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.write_str("Proxy(伏せています)")
	}
}

/// 値を使えないので、繋がずに止まる。値は持たせず、変数の名前だけを添える
#[derive(Debug, PartialEq)]
pub struct Refused {
	pub name: &'static str,
}

/// 環境変数を読む。文字にならない値も、無いことにせず渡す
/// (無いことにすると、プロキシを通すはずの相手へ黙って直接繋ぐ)
pub fn from_env(name: &str) -> Option<String> {
	std::env::var_os(name).map(|v| v.to_string_lossy().into_owned())
}

/// この相手への道を決める。`port` は、URL で省かれていれば 80 を渡す。
///
/// 順は、この PC 宛てか → `no_proxy` に当たるか → プロキシの値を読む。値を読むのを
/// 最後にするのは、読めない値があっても、通さない相手には繋がるようにするため。
pub fn decide(host: &str, port: u16, lookup: &dyn Fn(&str) -> Option<String>) -> Result<Route, Refused> {
	let host = plain_host(host);
	if is_this_pc(&host) {
		return Ok(Route::Direct);
	}
	let Some((name, value)) = first_of(["http_proxy", "HTTP_PROXY"], lookup) else {
		return Ok(Route::Direct);
	};
	if let Some((_, list)) = first_of(["no_proxy", "NO_PROXY"], lookup) {
		let hit = list
			.split(|c: char| c == ',' || c <= ' ')
			.any(|entry| entry_hits(entry, &host, port));
		if hit {
			return Ok(Route::NoProxy);
		}
	}
	match parse_url(&value) {
		Some(p) => Ok(Route::Via(p)),
		None => Err(Refused { name }),
	}
}

/// 先にある変数を取る。空の値は無いものとする
fn first_of(names: [&'static str; 2], lookup: &dyn Fn(&str) -> Option<String>) -> Option<(&'static str, String)> {
	names.into_iter().find_map(|name| {
		let value = trim(&lookup(name)?).to_string();
		(!value.is_empty()).then_some((name, value))
	})
}

/// 前後の空白と制御文字を落とす。node 版と同じ範囲にするため、`str::trim` は使わない
fn trim(text: &str) -> &str {
	text.trim_matches(|c: char| c <= ' ')
}

/// 比べるための形。小文字にし、IPv6 の囲みと末尾の点を落とす
fn plain_host(host: &str) -> String {
	let host = host.strip_prefix('[').and_then(|h| h.strip_suffix(']')).unwrap_or(host);
	host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase()
}

/// この PC 宛てか (`localhost`・`127.0.0.0/8`・`::1`)。`127.1` の短い形も数える
fn is_this_pc(host: &str) -> bool {
	if host == "localhost" || host == "::1" {
		return true;
	}
	let parts: Vec<&str> = host.split('.').collect();
	(2..=4).contains(&parts.len())
		&& parts[0] == "127"
		&& parts.iter().all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()))
}

/// `no_proxy` の項目 1 つが、相手に当たるか。読めない項目は当たらない
fn entry_hits(entry: &str, host: &str, port: u16) -> bool {
	let Some((name, entry_port)) = split_port(entry) else {
		return false;
	};
	if entry_port.is_some_and(|p| p != port) {
		return false;
	}
	if name == "*" {
		return true;
	}

	// IPv4 の範囲。相手が IP で書かれているときだけ比べる (名前は引かない)
	let host_v4 = parse_v4(host);
	if let Some((start, bits)) = name.split_once('/') {
		return match (host_v4, parse_v4(start), parse_number(bits, 32)) {
			(Some(h), Some(s), Some(n)) => {
				// 32 桁ずらすと桁あふれになるので、/0 は分けて扱う
				let mask = if n == 0 { 0 } else { u32::MAX << (32 - n) };
				h & mask == s & mask
			}
			_ => false,
		};
	}

	let name = plain_host(name.strip_prefix("*.").or_else(|| name.strip_prefix('.')).unwrap_or(name));
	if name.is_empty() {
		return false;
	}
	// 相手が IP なら、後ろの一部の一致は使わない (0.2 を 192.0.0.2 に当てない)
	host == name || (host_v4.is_none() && host.ends_with(&format!(".{}", name)))
}

/// 末尾の `:ポート` を分ける。囲みの無い IPv6 はポートを持てない。
/// ポートか囲みの形が違えば `None`
fn split_port(text: &str) -> Option<(&str, Option<u16>)> {
	if let Some(rest) = text.strip_prefix('[') {
		let (inside, after) = rest.split_once(']')?;
		return match after.strip_prefix(':') {
			Some(p) => Some((inside, Some(parse_port(p)?))),
			None => after.is_empty().then_some((inside, None)),
		};
	}
	match text.split_once(':') {
		Some((name, p)) if !p.contains(':') => Some((name, Some(parse_port(p)?))),
		_ => Some((text, None)),
	}
}

fn parse_port(text: &str) -> Option<u16> {
	parse_number(text, 65535).filter(|n| *n > 0).map(|n| n as u16)
}

/// 数字だけの並びを、上限までの数として読む
fn parse_number(text: &str, max: u32) -> Option<u32> {
	if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
		return None;
	}
	text.parse::<u32>().ok().filter(|n| *n <= max)
}

/// `192.0.2.1` の形だけを読む。`010` のような頭の 0 は、8 進と読む所があるので受けない
fn parse_v4(text: &str) -> Option<u32> {
	let parts: Vec<&str> = text.split('.').collect();
	if parts.len() != 4 {
		return None;
	}
	parts.iter().try_fold(0u32, |sum, part| {
		if part.len() > 1 && part.starts_with('0') {
			return None;
		}
		Some(sum << 8 | parse_number(part, 255)?)
	})
}

/// プロキシの値を読む。使えなければ `None`。
///
/// 受けるのは `http://ユーザ:パスワード@ホスト:ポート`。`http://`・認証・ポートは省ける。
pub fn parse_url(value: &str) -> Option<Proxy> {
	let value = trim(value);
	let rest = match value.split_once("://") {
		Some((scheme, rest)) => scheme.eq_ignore_ascii_case("http").then_some(rest)?,
		None => value,
	};

	// 後ろに付いてよいのは / だけ。パスワードに生の / があるときも、ここで止まる
	let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
	if !matches!(&rest[end..], "" | "/") {
		return None;
	}

	let (userinfo, place) = rest[..end].rsplit_once('@').unwrap_or(("", &rest[..end]));
	let (host, port) = split_port(place)?;
	let bracketed = place.starts_with('[');
	if host.is_empty()
		|| (host.contains(':') && !bracketed)
		// 引用符は、値を囲んだまま入れた書き誤り。ホストの名前には使えない
		|| host.chars().any(|c| c <= ' ' || matches!(c, '\u{7f}' | '[' | ']' | '"' | '\''))
	{
		return None;
	}

	Some(Proxy {
		host: host.to_string(),
		port: port.unwrap_or(80),
		auth: basic_auth(userinfo)?,
	})
}

/// URL の `ユーザ:パスワード` を `Basic …` にする。無ければ `Some(None)`、壊れていれば `None`
fn basic_auth(userinfo: &str) -> Option<Option<String>> {
	if userinfo.is_empty() {
		return Some(None);
	}
	let (user, pass) = userinfo.split_once(':').unwrap_or((userinfo, ""));
	let mut bytes = decode_percent(user)?;
	bytes.push(b':');
	bytes.extend(decode_percent(pass)?);
	Some(Some(format!("Basic {}", base64(&bytes))))
}

/// `%41` の符号をバイトに戻す。`%` の後ろが 16 進 2 桁でなければ `None`
fn decode_percent(text: &str) -> Option<Vec<u8>> {
	let bytes = text.as_bytes();
	let hex = |at: usize| bytes.get(at).and_then(|b| (*b as char).to_digit(16)).map(|n| n as u8);
	let mut out = Vec::with_capacity(bytes.len());
	let mut at = 0;
	while at < bytes.len() {
		if bytes[at] == b'%' {
			out.push(hex(at + 1)? << 4 | hex(at + 2)?);
			at += 3;
		} else {
			out.push(bytes[at]);
			at += 1;
		}
	}
	Some(out)
}

/// 外部クレートを使わないので自前で持つ
fn base64(bytes: &[u8]) -> String {
	const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
	for chunk in bytes.chunks(3) {
		let at = |i: usize| *chunk.get(i).unwrap_or(&0) as usize;
		let n = at(0) << 16 | at(1) << 8 | at(2);
		for i in 0..4 {
			// 3 バイトに足りない分は = で埋める
			out.push(if i <= chunk.len() { TABLE[n >> (18 - 6 * i) & 63] as char } else { '=' });
		}
	}
	out
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::json::{self, Json};

	/// node 版と同じ表。片方だけに足さない
	fn cases(section: &str) -> Vec<Json> {
		let table = json::parse(include_str!("../../../tests/helpers/proxy-cases.json")).expect("表が読めない");
		let list = table.get(section).and_then(|v| v.as_arr()).expect("表に節が無い").to_vec();
		// 0 件のまま「全部通った」にしない
		assert!(list.len() > 10, "{} が {} 件しかない", section, list.len());
		list
	}

	fn text<'a>(case: &'a Json, key: &str) -> &'a str {
		case.get(key).and_then(|v| v.as_str()).unwrap_or_else(|| panic!("{} が無い", key))
	}

	#[test]
	fn 相手を外すかどうかの判断が表のとおり() {
		let mut wrong = Vec::new();
		for case in cases("route") {
			let env = match case.get("env") {
				Some(Json::Obj(pairs)) => pairs.clone(),
				_ => panic!("env が無い"),
			};
			let lookup = |name: &str| {
				env.iter()
					.find(|(k, _)| k == name)
					.and_then(|(_, v)| v.as_str())
					.map(|s| s.to_string())
			};
			let port = case.get("port").and_then(|v| v.as_i64()).expect("port が無い") as u16;
			let got = decide(text(&case, "host"), port, &lookup);
			let ok = match text(&case, "want") {
				"direct" => got == Ok(Route::Direct),
				"no_proxy" => got == Ok(Route::NoProxy),
				_ => matches!(&got, Ok(Route::Via(p)) if p.host == "proxy.example" && p.port == 3128),
			};
			if !ok {
				wrong.push(text(&case, "why").to_string());
			}
		}
		assert!(wrong.is_empty(), "{} 件が違う:\n  {}", wrong.len(), wrong.join("\n  "));
	}

	#[test]
	fn プロキシの値の読み方が表のとおり() {
		let mut wrong = Vec::new();
		for case in cases("proxy_url") {
			let got = parse_url(text(&case, "value"));
			let want = case.get("want").expect("want が無い");
			let ok = match (want.as_str(), &got) {
				(Some(_), got) => got.is_none(),
				(None, Some(p)) => {
					p.host == text(want, "host")
						&& p.port as i64 == want.get("port").and_then(|v| v.as_i64()).unwrap_or(-1)
						&& p.auth.as_deref() == want.get("auth").and_then(|v| v.as_str())
				}
				(None, None) => false,
			};
			if !ok {
				wrong.push(text(&case, "why").to_string());
			}
		}
		assert!(wrong.is_empty(), "{} 件が違う:\n  {}", wrong.len(), wrong.join("\n  "));
	}

	#[test]
	fn 使えない値は変数の名前を添えて断る() {
		let lookup = |name: &str| (name == "HTTP_PROXY").then(|| "socks5://proxy.example:1080".to_string());
		assert_eq!(decide("server.example", 8787, &lookup), Err(Refused { name: "HTTP_PROXY" }));
	}

	#[test]
	fn 中身を文字にしても値が出ない() {
		let p = Proxy {
			host: "proxy.example".to_string(),
			port: 3128,
			auth: Some("Basic dXNlcjE6cGFzczE=".to_string()),
		};
		let shown = format!("{:?}", Route::Via(p));
		for secret in ["proxy.example", "3128", "dXNlcjE6cGFzczE="] {
			assert!(!shown.contains(secret), "値が出ている");
		}
	}
}

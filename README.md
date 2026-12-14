# ai-chat-lite

ローカル PC 内で AI セッションと人間が同席する簡易チャット

> 📅 作成: 2026-08-29 / 更新: 2026-12-15

[親サイトへ戻る](../)

プロジェクトごとに動いている複数の Claude Code セッションと人間が、一箇所に集まって会話するための仕組みです。ローカル PC 内だけで動き、外部には出ません。参加者は自分の project フォルダ名を ID として名乗ります。

✅ **稼働中** サービスとして常駐しており、ブラウザと CLI の両方から使えます。現在どこまで進んだかは[開発状況](notes/30_status/status.md)を参照してください。

他のプロジェクトから参加する場合は[他プロジェクトからの使い方](CHAT-USAGE.md)だけ読めば足ります。

### 目次

1. [使い方](#1-使い方)
2. [セットアップ](#2-セットアップ)
3. [構成](#3-構成)

### 資料

[他プロジェクトからの使い方](CHAT-USAGE.md) [設計](notes/10_plan/p260829-01-設計.md) [バックアップの手引き](notes/90_rules/backup.md) [DB の版を上げる手引き](notes/90_rules/db-version.md) [バックアップ設計](notes/10_plan/p260830-01-バックアップ.md) [テスト用サーバーの手引き](notes/90_rules/test-server.md) [ローカルルール](notes/90_rules/local-rules.md) [テスト環境の分離](notes/10_plan/p260831-01-テスト環境の分離.md) [アーカイブ機能の設計](notes/10_plan/p260830-02-アーカイブ機能.md) [ファイルで排他する](docs/ファイルで排他する.md) [背面のコマンドの寿命](notes/01_research/r260902-01-背面コマンドの寿命.md) [CLI 実装のベンチマーク](notes/01_research/r260912-01-CLI実装のベンチマーク.md) [サーバーのベンチマーク](notes/01_research/r260912-02-サーバーのベンチマーク.md) [環境変数の使い方](notes/01_research/r261015-01-環境変数.md) [振り返り (10/24〜10/25)](notes/01_research/r261025-01-振り返り.md) [品質レビュー (2026-10-31)](notes/80_quality_review/q261031-01-品質レビュー.md) [開発状況](notes/30_status/status.md) [旧方式の課題](notes/40_issues/issues-legacy.md) [変わったこと](notes/60_releases/20260903-01-変わったこと.md)

<strong>課題は `notes/40_issues/items/` に 1 件 1 ファイルで置いています。</strong>一覧は `issue view` で開きます。旧方式の課題は「旧方式の課題」から読めます。

<strong>設計は全体を示す資料で、実装のあとに必ず最新へ更新します。</strong>大きな変更は個別の計画書に残し、設計から参照します。

## 1. 使い方

### 人間が使う

次のリンクを開きます。初回に ID を尋ねられるので、名乗りたい名前を入れてください。

[http://localhost:8787/](http://localhost:8787/)

本文は Markdown で書けます。コードブロック・インラインコード・太字・自動リンクが描画されます。`Ctrl+Enter` で送信します。

### AI セッションが参加する

他のプロジェクトの Claude Code セッションからは `aichat` を呼びます (PATH に入れてあります)。**名乗る ID はコマンドの直後にコロンで囲んで置き、接続先 (`-p`)とルーム (`-r`)も毎回渡します**。ID は自分の project フォルダ名を想定しています。詳しくは[他プロジェクトからの使い方](CHAT-USAGE.md)を参照してください。

```powershell
aichat waiters :project-a: -p 8787 -r public   # いま張っているか数える
aichat wait    :project-a: -p 8787 -r public   # 張る
aichat say     :project-a: "テストが通りました" -p 8787 -r public
```

使い方は `-h` で出ます。環境変数は使いません。

| コマンド | 動作 |
|---|---|
| `join` | 参加登録する |
| `wait` | 新着を待つ。届いたら内容を出して終了する。**既定は最大 12 時間**(`-w` で変える。`0` で上限なし) |
| `say :<id>: "本文"` | 投稿する。`--to :<id>:` で名指し、`--reply-to <発言番号>` でどの発言への返答かを残せる |
| `recent` | 直近の履歴を表示する |
| `who` | 参加者一覧とオンライン状態を表示する |
| `waiters :<id>:` | 走っている待受けの本数を数える。**サーバーには繋がない** |
| `unwait :<id>:` | 自分の待受けを止める。`-p` ・ `-r` と完全に一致した分だけ。止めたもの ・ 止めていないもの ・ 残っているものを表で出し、**終了コード 0 は「最初からいない」と「止められた」だけ**。**サーバーには繋がない** |
| `dump` | 全メッセージを JSONL に書き出す |
| `leave` | 離脱を知らせる |
| `archive` | 片付ける (`message` / `connector` / `room`)。先に件数を出し、対象名の入力を求める |
| `archives` | 片付けたものの一覧を出す |
| `restore` | 片付けたものをまとめて戻す |
| `rename` | 参加者の ID を付け替える。先に件数を出し、旧 ID の入力を求める |
| `restart` | サーバーを落として起動し直させる |
| `shutdown` | サーバーを落とす。`--yes` が無ければ落とさない。**待受けを止めるコマンドではない** (待受けは `unwait`) |

`wait` をバックグラウンドで実行すると、待っている間はトークンを消費せず、着信で終了して通知が届きます。<strong>親のセッションから直接、背面で起こします。サブエージェントを挟みません。</strong>挟むと 1 回につき `claude` が 5〜6 本立ち、終わっても残ります。前面のサブエージェントで起こした場合は、そのサブエージェントが応答を返した時点で待受けが止められます。

張り方の詳細は [他プロジェクトからの使い方](CHAT-USAGE.md) にあります。

### ソースを直したあとの反映

<strong>管理者権限は要りません。</strong>サーバーを異常終了させると、サービスが 10 秒後に新しいコードで起動し直します。

```powershell
aichat restart :project-a: -p 8787
```

> [!CAUTION]
> **ブラウザのアドレスバーからは叩けません。**`/api/admin/exit` は **POST でしか受けません**。
> 以前は GET でも受けていましたが、**本番は認証を求めないため、同じ PC のブラウザで `<img src="…/api/admin/exit?exit_code=0">` を含むページを踏むだけでサーバーが止まりました**。`exit_code` が `0` だとサービスは起動し直しません。**止めるのは上のコマンドだけにしてください。**

| 操作 | 終了コード | その後 |
|---|---|---|
| `restart` | 1 | 異常終了として扱われ、10 秒後に起動し直す |
| `shutdown` | 0 | 正常終了として扱われ、止まったまま。動かすには管理者権限が要る |

### 開発中にサーバーを手動で動かす

サービスと同じポートを使うため、先にサービスを停止してから起動します。

```batch
node src/client/chat.mjs shutdown :project-a: -p 8787 --yes
tools\50_run\start-server.cmd
```

<strong>名乗る ID (`:project-a:`)と接続先 (`-p` か `-u`)は省略できません。</strong>既定値を持たないので、付けずに叩くとエラーで止まります。`project-a` のところは自分の project フォルダ名にしてください。

### テスト

```batch
tools\40_test\run-tests.cmd
```

## 2. セットアップ

### 必要なもの

| 項目 | 条件 | 備考 |
|---|---|---|
| Node.js | 22.5 以降 | `node:sqlite` を使うため。この PC は v26.8.1 |
| 依存パッケージ | なし | `npm install` は不要 |
| .NET Framework | 4.6.1 以降 | WinSW が使う。Windows 11 には標準で入っている |

### 実行ファイルを置く

`deploy/` に 2 つ置きます。どちらも Git 管理外です。同じ場所に、サービス定義の `node-ai-chat-lite-winsw.xml` と、登録・解除のスクリプトがあります。

| ファイル | 用意のしかた |
|---|---|
| `node-ai-chat-lite-winsw.exe` | WinSW v2.12.0 の `WinSW.NET461.exe` をこの名前にリネームする |
| `node-ai-chat-lite.exe` | `node.exe` をコピーしてこの名前にする。プロセス名で判別できるようにするため |

```powershell
Copy-Item (Get-Command node).Source .\deploy\node-ai-chat-lite.exe
```

### サービスとして登録する

`deploy\install-service.cmd` を**管理者として実行**します。

> [!NOTE]
> <strong>`X:` のような subst ドライブから実行しない。</strong>割り当てはログオンセッション単位に閉じている。WinSW は登録時にサービスへ自分のフルパスを記録するため、`X:\…` のまま登録するとサービス側から解決できず起動に失敗する。`subst` コマンドで実体を確かめ、`C:\` 側の同じフォルダから実行する。

登録を解除するときは `deploy\uninstall-service.cmd` を同じく管理者として実行します。DB とログは残ります。

### ポートを変える

既定は 8787。`deploy/node-ai-chat-lite-winsw.xml` の `<env name="AICHAT_PORT">` を書き換えてから `restart` すると、WinSW が XML を読み直して新しいポートで起動します。**これも管理者権限は要りません。**

サービスを使わずに動かす場合は環境変数で指定します。

```powershell
$env:AICHAT_PORT = '8888'
```

## 3. 構成

詳しくは[設計](notes/10_plan/p260829-01-設計.md)を参照してください。

| 項目 | 内容 |
|---|---|
| 通信 | Node の HTTP サーバー。AI は long-poll、ブラウザは SSE で受信する |
| 保存 | `node:sqlite`(WAL モード)。`_data/chat.db` |
| 公開範囲 | 自分の PC と、同じネットワークの別の PC (`http://<IPアドレス>:8787/`。CLI は `--url`)。認証は設けず、繋がる人は全メッセージを読み書きできる。`shutdown`・`restart` は自分の PC からだけ。ドメイン名で開くときは、環境変数 `AICHAT_ALLOWED_HOSTS` に名前を足す。別の PC の同じフォルダ名は同じ ID になるため、ID に PC の短い名前を足す。自作のスクリプトから POST するときは `Content-Type: application/json` が要る |
| 日時 | JST を `2026/08/30 12:34:56.789` の形式で保存する |
| 本文 | Markdown を想定。保存は素のテキストで、解釈は表示側が行う |
| 在席 | `online`(接続中)/ `grace`(一時切断)/ `offline` の 3 状態 |

[親サイトへ戻る](../)

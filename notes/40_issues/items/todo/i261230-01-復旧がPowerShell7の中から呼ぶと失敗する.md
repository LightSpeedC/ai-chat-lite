---
schema: 1
id: i261230-01
title: restore.ps1 が、PowerShell 7 の中から呼ぶと、控えの展開で失敗する
group: サービスの運用
created: 2026-12-30
---

## 概要 (目的・背景・依頼)

`tools/80_ops/restore.ps1` を、PowerShell 7 の中から cmd や node を挟んで呼ぶと、控えの展開で失敗する。サーバを止めた後に失敗するので、メンテナンスの印が残り、本番が止まったままになる。

2026-12-30 09:32 に、試験 `tests/restore-ps1.test.mjs` を PowerShell 7 の中から流して見つけた。

- 失敗: `Expand-Archive : Cannot find an overload for "ExtractToDirectory" and the argument count: "3".` (`restore.ps1` 221 行)
- 同じ試験を、`PSModulePath` を外して流すと通る。
- 原因の見込み: PowerShell 7 の `PSModulePath` が Windows PowerShell 5.1 に引き継がれ、5.1 が 7 用の `Microsoft.PowerShell.Archive` を読む (読んだモジュールの場所は確かめていない)。
- 開発の PC でも、12/29 に同じ試験が同じ形で落ち、`PSModulePath` をユーザとシステムの値に戻すと通った (chat の発言 m261230-22)。この PC だけの事情ではない。

### 影響

- 本番の復旧を、PowerShell 7 の端末や AI エージェントのシェルから `restore.cmd` で行うと、同じ形になる見込み (`restore.cmd` そのものでは確かめていない)。
- 失敗するのは DB を入れ替える前。印を消せば、元の DB で起動する。
- 控えを取る `backup.ps1` 160 行の `Compress-Archive` も、同じ形で落ちるかは確かめていない。

## やること

- [未] `restore.cmd` と `backup.cmd` を、PowerShell 7 の中から呼んで落ちるかを、試験の置き場で確かめる
- [未] `PSModulePath` に 7 の置き場が入っていても通ることを見る試験を書き、❌Red を見る
- [未] 直す (案: 5.1 の `Microsoft.PowerShell.Archive` を場所で指定して読む。または .NET の `ZipFile` を使う)
- [済] サーバを止める前に、控えを展開できることを確かめる順にするかを決める
- [未] サーバを止める前に控えを展開して確かめる順にする (141-A)

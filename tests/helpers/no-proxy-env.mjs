/*
 * 読み込むだけで、このプロセスから、CLI の行き先を変える環境変数を消す
 * (プロキシは i261227-0a、AICHAT_URL は i261230-02)。
 *
 *   import './helpers/no-proxy-env.mjs';
 *
 * CLI は http_proxy を見て経路を変える。変数のある PC で試験を流すと、CLI が
 * プロキシを通ろうとして、試験の結果が PC によって変わる。AICHAT_URL はもっと悪い。
 * 接続先を書き忘れた試験の発言が、本番に入る。CLI を起こす試験は、必ずこれを
 * 読み込む (読み忘れは tests/client-aichat-url.test.mjs が落とす)。
 * 子のプロセスは、ここで消した後の変数を受け継ぐ。
 *
 * 消すのはこのプロセスの分だけで、PC の設定は変えない。
 */
for (const name of Object.keys(process.env)) {
	if (/^((https?|no|all)_proxy|AICHAT_URL)$/i.test(name)) delete process.env[name];
}

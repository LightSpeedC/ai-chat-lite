/*
 * 読み込むだけで、このプロセスからプロキシの環境変数を消す (i261227-0a)。
 *
 *   import './helpers/no-proxy-env.mjs';
 *
 * CLI は http_proxy を見て経路を変える。変数のある PC で試験を流すと、CLI が
 * プロキシを通ろうとして、試験の結果が PC によって変わる。CLI を起こす試験は、
 * 必ずこれを読み込む。子のプロセスは、ここで消した後の変数を受け継ぐ。
 *
 * 消すのはこのプロセスの分だけで、PC の設定は変えない。
 */
for (const name of Object.keys(process.env)) {
	if (/^(https?|no|all)_proxy$/i.test(name)) delete process.env[name];
}

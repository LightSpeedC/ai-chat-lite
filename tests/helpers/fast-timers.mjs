/*
 * CLI の繋ぎ直しの待ちを、試験のときだけ縮める。
 *
 *   node --import <このファイル> src/client/chat.mjs …
 *
 * CLI は 10 秒おきに 6 回 (wait は 60 回)繋ぎ直す。諦めるまでを確かめる試験を
 * そのまま流すと、1 本ごとに 1 分かかる。CLI の側に間隔を変える口を作ると、
 * 本番でも変えられてしまうので、起こす側で時計だけを 100 倍速くする。
 *
 * 1 秒に満たない待ちは変えない。
 */
const realSetTimeout = globalThis.setTimeout;

globalThis.setTimeout = Object.assign(
	(fn, ms, ...args) => realSetTimeout(fn, ms >= 1000 ? ms / 100 : ms, ...args),
	realSetTimeout
);

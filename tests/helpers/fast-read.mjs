/*
 * CLI の読みの上限 (60 秒から)を、試験のときだけ 6 倍速くする。
 *
 *   node --import <このファイル> src/client/chat.mjs …
 *
 * 答えも切りもしない相手を見切るまでを確かめる試験だけで使う。ほかの試験で使うと、
 * PC が混んで答えが遅れたときに、見切ってやり直し、要求の数が合わなくなる
 * (20 倍で全部に使ったら、3 件が落ちた)。
 *
 * 版を聞くときの 3 秒は変えない。
 */
import { ClientRequest } from 'node:http';

const realSetTimeout = ClientRequest.prototype.setTimeout;

ClientRequest.prototype.setTimeout = function (ms, ...args) {
	return realSetTimeout.call(this, ms >= 10_000 ? ms / 6 : ms, ...args);
};

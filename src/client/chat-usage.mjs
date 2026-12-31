import { join } from 'node:path';
import { PORT } from '../server/config.mjs';
import { ID_WRAP, OPTIONS, COMMANDS, ADMIN_COMMANDS } from './options.mjs';
import { width, PLACE, CONNECTOR_ID, ROOM } from './chat-ctx.mjs';

/*
 * 使い方の表示 (i261216-01 で chat.mjs から切り出した)。
 */
/**
 * 説明を桁で揃える。
 *
 * 日本語は半角 2 つ分の幅で表示されるため、文字数ではなく表示幅で数える。
 * 文字数で揃えると、日本語を含む行だけ右にずれる。
 */
export const HELP_COLUMN = 40;

export function helpLine(indent, left, desc) {
	const head = ' '.repeat(indent) + left;
	const pad = Math.max(1, HELP_COLUMN - width(head));
	return head + ' '.repeat(pad) + desc;
}

/** オプション 1 つを「--long <arg>  -s」の形にする */
export function optionLabel(o) {
	const long = `--${o.long}${o.arg ? ' ' + o.arg : ''}`;
	return o.short ? `${long}  -${o.short}` : long;
}

/** コマンドと、そのコマンドだけのオプションを並べる */
export function commandBlock(list) {
	const lines = [];
	for (const c of list) {
		lines.push(helpLine(2, c.arg ? `${c.name} ${c.arg}` : c.name, c.desc));
		for (const o of OPTIONS.filter((x) => x.cmd === c.name)) {
			lines.push(helpLine(6, optionLabel(o), o.desc));
		}
	}
	return lines.join('\n');
}

export function usage() {
	const globals = OPTIONS.filter((o) => o.cmd === null)
		.map((o) => helpLine(2, optionLabel(o), o.desc))
		.join('\n');

	console.log(`ai-chat-lite クライアント

  接続先: ${PLACE.display ?? `(未指定)  ← --port ${PORT} か --url <URL> を渡してください`}
  名乗る ID: ${CONNECTOR_ID ?? `(未指定)  ← コマンドの直後に ${ID_WRAP}<自分のID>${ID_WRAP} を置いてください`}
  ルーム: ${ROOM}         (--room で変更できる)

コマンド:
${commandBlock(COMMANDS)}

サーバーの操作 (管理者権限は要らない):
${commandBlock(ADMIN_COMMANDS)}

どのコマンドにも付けられるもの:
${globals}
`);
}

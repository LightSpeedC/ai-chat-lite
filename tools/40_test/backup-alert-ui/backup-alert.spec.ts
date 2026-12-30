/*
 * 控えが古いときの帯と dialog を、本物のブラウザで確かめる (i261227-02)。
 *
 *   playwright-test --test-dir tools/40_test/backup-alert-ui --out-dir tmp/ui --project=chromium
 *
 * いつ出すかの細かい場合分けは tests/web-backup-alert.test.mjs で見る。ここで見るのは、
 * 部品がつながっていること・focus とキーの実際の動き・見た目である。
 */
import { test as base, expect, type Page } from '@playwright/test';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { join, resolve } from 'node:path';

const root = resolve(__dirname, '..', '..', '..');
const SHOTS = join(root, 'tmp', 'ui', 'shots');
const HOUR = 3600 * 1000;

type Server = { url: string; shown: () => number; set: (state: unknown) => Promise<void> };

const test = base.extend<{ server: Server }>({
	server: async ({}, use) => {
		const child = spawn(process.execPath, [join(__dirname, 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
		let shown = 0;
		const waiting: ((value: any) => void)[] = [];
		createInterface({ input: child.stdout }).on('line', (line) => {
			if (!/^[{"]/.test(line)) return; // サーバのログ
			const value = JSON.parse(line);
			if (value === 'shown') shown++;
			else waiting.shift()?.(value);
		});
		const next = () => new Promise<any>((done) => waiting.push(done));
		const { url } = await next();
		await use({
			url,
			shown: () => shown,
			set: async (state) => {
				const answered = next();
				child.stdin.write(`${JSON.stringify(state)}\n`);
				await answered;
			},
		});
		const gone = new Promise((done) => child.on('exit', done));
		child.stdin.end();
		await gone;
	},
});

const old = (date = '2026/12/30') => ({
	date, alert: true, items: [{ kind: 'hourly', label: '毎時', reason: 'old', newest: Date.now() - 5 * HOUR - 60000 }],
});
const fine = { date: '2026/12/30', alert: false, items: [] };
const band = (page: Page) => page.locator('#backup-band');
const dialog = (page: Page) => page.locator('#backup-dialog');

/** 名乗る ID を決めて開く */
async function open(page: Page, server: Server) {
	await page.addInitScript(() => localStorage.setItem('aichat.connector_id', 'human1'));
	await page.goto(server.url);
	await expect(page.locator('#connector-count')).toHaveText('1');
}

test('開いたときにすでに古ければ、帯と dialog が出て、サーバへ 1 回知らせる', async ({ page, server }) => {
	await server.set(old());
	await open(page, server);
	await expect(dialog(page)).toBeVisible();
	await expect(band(page)).toContainText('から増えていません (5 時間)');
	await expect.poll(server.shown).toBe(1);
	await page.screenshot({ path: join(SHOTS, 'dialog.png') });

	await page.getByRole('button', { name: '閉じる' }).click();
	await expect(dialog(page)).toBeHidden();
	await expect(band(page)).toBeVisible();
	await page.screenshot({ path: join(SHOTS, 'band.png') });

	await page.reload();
	await expect(band(page)).toBeVisible();
	await expect(dialog(page)).toBeHidden();
	expect(server.shown()).toBe(1);
});

test('開いた直後の Enter と空白では閉じない。Esc では閉じ、その日は出ない', async ({ page, server }) => {
	await open(page, server);
	await server.set(old());
	await expect(dialog(page)).toBeVisible();
	await page.keyboard.press('Enter');
	await page.keyboard.press('Space');
	await expect(dialog(page)).toBeVisible();
	await page.keyboard.press('Escape');
	await expect(dialog(page)).toBeHidden();
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await expect(dialog(page)).toBeHidden();
	await server.set(old('2026/12/31'));
	await expect(dialog(page)).toBeVisible();
});

test('打っている間は待ち、書きかけの発言と入力の位置が残る', async ({ page, server }) => {
	await open(page, server);
	await page.locator('#input').fill('書きかけの発言');
	await page.locator('#input').press('ArrowLeft');
	await server.set(old());
	await expect(band(page)).toBeVisible();
	await expect(dialog(page)).toBeHidden();
	await expect(dialog(page)).toBeVisible({ timeout: 8000 });
	await page.keyboard.press('Escape');
	await expect(page.locator('#input')).toBeFocused();
	await page.keyboard.type('X');
	await expect(page.locator('#input')).toHaveValue('書きかけの発X言');
});

test('ほかの dialog とは重ならず、閉じた後に出る', async ({ page, server }) => {
	await open(page, server);
	await page.locator('#new-room').click();
	await server.set(old());
	await page.waitForTimeout(2500);
	await expect(dialog(page)).toBeHidden();
	await page.getByRole('button', { name: 'やめる' }).click();
	await expect(dialog(page)).toBeVisible({ timeout: 8000 });
});

test('ルームを変えても帯が残り、控えが戻ると帯も dialog も消える', async ({ page, server }) => {
	await open(page, server);
	await server.set(old());
	await expect(dialog(page)).toBeVisible();
	await page.keyboard.press('Escape');
	await page.locator('#new-room').click();
	await page.locator('#room-input').fill('dev');
	await page.getByRole('button', { name: '決定' }).click();
	await expect(page.locator('#room-select')).toHaveValue('dev');
	await expect(band(page)).toBeVisible();

	await server.set(old('2026/12/31'));
	await expect(dialog(page)).toBeVisible();
	await server.set(fine);
	await expect(dialog(page)).toBeHidden();
	await expect(band(page)).toBeHidden();
});

test('控えの状態を送らない古いサーバでも、発言とルームの切り替えが今までどおり動く', async ({ page, server }) => {
	const errors: string[] = [];
	page.on('pageerror', (err) => errors.push(err.message));
	await open(page, server);
	await page.evaluate(() => window.dispatchEvent(new Event('focus')));
	await page.locator('#input').fill('こんにちは');
	await page.locator('#send').click();
	await expect(page.locator('.msg .body', { hasText: 'こんにちは' })).toBeVisible();
	await expect(band(page)).toBeHidden();
	await expect(dialog(page)).toBeHidden();
	await expect(page.locator('#banner')).toBeHidden();
	expect(errors).toEqual([]);
});

test('幅 400px でも、帯と dialog がはみ出さない', async ({ page, server }) => {
	await page.setViewportSize({ width: 400, height: 760 });
	const state = old();
	state.items.push({ kind: 'weekly', label: '毎週', reason: 'old', newest: Date.now() - 17 * 24 * HOUR });
	await server.set(state);
	await open(page, server);
	await expect(dialog(page)).toBeVisible();
	const box = (await dialog(page).boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(400);
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(400);
	await page.screenshot({ path: join(SHOTS, 'narrow.png') });
});

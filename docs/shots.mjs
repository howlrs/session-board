// README と記事に使う画像を、見本データから撮り直す。
//   npm run shots            すべて
//   npm run shots -- plan    名前に plan を含むものだけ
// puppeteer と ffmpeg を使う（どちらもこの画面の動作には要らない）。本物のセッションは読まない。
import { execFileSync, execSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Reply } from '../lib/reply.mjs';
import { sampleBoard } from '../lib/sample.mjs';
import { createApp } from '../server.mjs';

const puppeteer = createRequire(join(execSync('npm root -g').toString().trim(), '/'))('puppeteer');
const OUT = fileURLToPath(new URL('images/', import.meta.url));
const only = process.argv[2];
const ids = { form: 'sample-session-0', report: 'sample-session-1', search: 'sample-session-2', mail: 'sample-session-7', logs: 'sample-session-8', members: 'sample-session-9', cart: 'sample-session-13' };

/** 見本のサーバーを立てて、1 枚撮るごとに片付ける。 */
async function withPage({ width = 1280, height = 800, dense = false, models = false, count = 20, open = [], key = true, scale = 2 }, run) {
  const board = sampleBoard(Date.now(), count);
  const server = createApp(board, { demo: true, reply: new Reply({ board, terminal: board.terminal, key: 'demo', logDir: board.stepsDir }) });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  const browser = await puppeteer.launch({ args: ['--no-sandbox', '--force-color-profile=srgb', '--lang=ja'] });
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.setViewport({ width, height, deviceScaleFactor: scale });
    await page.evaluateOnNewDocument((settings) => { for (const [name, value] of Object.entries(settings)) localStorage.setItem(`session-board:${name}`, value); }, { dense: dense ? '1' : '0', models: models ? '1' : '0' });
    const hash = open.length ? `#${open.map((name) => ids[name]).join(',')}` : '';
    await page.goto(`http://127.0.0.1:${server.address().port}/${hash}`);
    await page.waitForSelector('.row');
    if (open.length && key) await page.waitForFunction(() => [...document.querySelectorAll('.screen')].every((screen) => screen.textContent.length > 20));
    await sleep(500);
    await run(page, { board, server });
    if (errors.length) throw new Error(errors.join('\n'));
  } finally {
    await browser.close();
    server.closeAllConnections();
    server.close();
    rmSync(board.home, { recursive: true });
  }
}

/** 要素の集まりを囲む範囲だけを撮る。 */
async function clip(page, path, selectors, pad = 12) {
  const box = await page.evaluate((list) => {
    const boxes = list.flatMap((selector) => [...document.querySelectorAll(selector)]).map((node) => node.getBoundingClientRect()).filter((rect) => rect.width && rect.height);
    const left = Math.min(...boxes.map((rect) => rect.left));
    const top = Math.min(...boxes.map((rect) => rect.top)) + scrollY;
    return { x: left, y: top, width: Math.max(...boxes.map((rect) => rect.right)) - left, height: Math.max(...boxes.map((rect) => rect.bottom)) + scrollY - top };
  }, selectors);
  const x = Math.max(0, box.x - pad);
  const y = Math.max(0, box.y - pad);
  await page.screenshot({ path, clip: { x, y, width: box.width + pad * 2, height: box.height + pad * 2 }, captureBeyondViewport: true });
}

/** 開いた行が、上の固定の見出しのすぐ下に来るように動かす。 */
const showOpened = async (page) => {
  await page.evaluate(() => {
    const row = document.querySelector('.title[aria-expanded="true"]').closest('tr');
    scrollTo(0, row.getBoundingClientRect().top + scrollY - document.querySelector('.bar').offsetHeight - 12);
  });
  await sleep(200);
};
const press = (page, label) => page.evaluate((text) => [...document.querySelectorAll('.ask .options button')].find((button) => button.querySelector('b').textContent.startsWith(text)).click(), label);

const shots = {
  overview: [{ dense: true }, (page, path) => page.screenshot({ path })],
  'overview-wide': [{ dense: true, width: 1600, height: 900 }, (page, path) => page.screenshot({ path })],
  standard: [{ count: 7 }, (page, path) => page.screenshot({ path })],
  limits: [{ dense: true, width: 1440 }, (page, path) => clip(page, path, ['#accounts'])],
  'limits-by-model': [{ dense: true, width: 1440, models: true }, (page, path) => clip(page, path, ['#accounts'])],
  progress: [{ width: 1440, height: 1600, count: 7 }, (page, path) => clip(page, path, ['.row:nth-child(3)', '.row:nth-child(6)'], 0)],
  detail: [{ open: ['report'], height: 900, count: 7 }, async (page, path) => { await showOpened(page); await clip(page, path, ['.title[aria-expanded="true"]', '.detail'], 12); }],
  'reply-choice': [{ open: ['form'], width: 1440, height: 900 }, async (page, path) => { await showOpened(page); await clip(page, path, ['.live'], 0); }],
  'reply-in-list': [{ open: ['form'], dense: true }, (page, path) => page.screenshot({ path })],
  'reply-multi': [{ open: ['mail'], width: 1440, height: 900 }, async (page, path) => {
    for (const label of ['予約の日時', '変更と取り消し']) { await press(page, label); await page.waitForFunction((text) => [...document.querySelectorAll('.option[aria-checked="true"] b')].some((node) => node.textContent.startsWith(text)), {}, label); await sleep(400); }
    await showOpened(page);
    await clip(page, path, ['.live'], 0);
  }],
  'reply-permission': [{ open: ['logs'], width: 1440, height: 900 }, async (page, path) => { await showOpened(page); await clip(page, path, ['.live'], 0); }],
  'reply-plan': [{ open: ['members'], width: 1440, height: 1000 }, async (page, path) => { await showOpened(page); await clip(page, path, ['.live'], 0); }],
  'reply-text': [{ open: ['search'], width: 1440, height: 900 }, async (page, path) => {
    await page.type('.reply textarea', 'ありがとうございます。試験が通ったら、変更の前と後で\n最初の表示にかかる時間を比べて、表にしてください。');
    await showOpened(page);
    await clip(page, path, ['.live'], 0);
  }],
  mobile: [{ width: 390, height: 844, open: ['form'], scale: 2 }, async (page, path) => { await showOpened(page); await page.screenshot({ path }); }],
  'mobile-list': [{ width: 390, height: 844, dense: true, scale: 2 }, async (page, path) => {
    await page.evaluate(() => scrollTo(0, document.querySelector('#board').getBoundingClientRect().top + scrollY - document.querySelector('.bar').offsetHeight));
    await sleep(200);
    await page.screenshot({ path });
  }],
  stale: [{ dense: true, height: 420 }, async (page, path, { server }) => {
    server.closeAllConnections();
    server.close();
    await page.waitForFunction(() => document.body.classList.contains('stale'), { timeout: 20_000 });
    await page.screenshot({ path });
  }],
};

for (const [name, [settings, run]] of Object.entries(shots)) {
  if (only && !name.includes(only)) continue;
  await withPage(settings, (page, context) => run(page, join(OUT, `${name}.png`), context));
  console.log(`${name}.png`);
}

// 表紙と仕組みの図。docs/figures/ のページを撮る。
for (const [name, file, width, height] of [['cover', 'cover.html', 1200, 630], ['cover-square', 'cover.html', 940, 940], ['how-it-works', 'how-it-works.html', 1200, 620]]) {
  if (only && !name.includes(only)) continue;
  const browser = await puppeteer.launch({ args: ['--no-sandbox', '--allow-file-access-from-files', '--force-color-profile=srgb'] });
  const page = await browser.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 2 });
  await page.goto(new URL(`figures/${file}`, import.meta.url).href, { waitUntil: 'networkidle0' });
  await page.screenshot({ path: join(OUT, `${name}.png`) });
  await browser.close();
  console.log(`${name}.png`);
}

// 質問に答えると、行が「作業中」に戻るまでの動画。
if (!only || 'reply'.includes(only) || only === 'gif') {
  const frames = mkdtempSync(join(tmpdir(), 'session-board-frames-'));
  await withPage({ open: ['form'], width: 1280, height: 720, scale: 1 }, async (page) => {
    let frame = 0;
    const hold = async (count) => { for (let i = 0; i < count; i += 1) { await page.screenshot({ path: join(frames, `${String(frame += 1).padStart(4, '0')}.png`) }); await sleep(60); } };
    await showOpened(page);
    await hold(14);
    const button = await page.evaluateHandle(() => document.querySelectorAll('.ask .option')[1]);
    await button.hover();
    await hold(8);
    await button.click();
    await hold(34);
  });
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', '8', '-i', join(frames, '%04d.png'), '-vf', 'split[a][b];[a]palettegen=max_colors=96[p];[b][p]paletteuse=dither=none', join(OUT, 'reply.gif')]);
  rmSync(frames, { recursive: true });
  console.log('reply.gif');
}

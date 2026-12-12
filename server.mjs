import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from './lib/board.mjs';
import { Reply, loadKey } from './lib/reply.mjs';
import { stateDir } from './lib/steps.mjs';

const HOST = '127.0.0.1';
const ROOT = fileURLToPath(new URL('.', import.meta.url));
const PUBLIC = join(ROOT, 'public');
const FILES = new Set(['index.html', 'app.js', 'reply.js', 'style.css', 'tokens.css', 'base.css', 'favicon.svg']);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

/** board.read() の結果を 1 秒ごとに見て、変わった時だけ開いている画面へ送る。 */
export function createApp(board, { demo = false, interval = 1000, reply = null } = {}) {
  const clients = new Set();
  // 画面に出す起動の例。見本では、この PC の置き場所を見せない。
  const launcher = join(demo ? '~/session-board' : ROOT.replace(homedir(), '~'), 'bin/in-board');
  let timer = null;
  let last = '';

  const snapshot = () => {
    try {
      const { at, accounts, sessions } = board.read();
      return { at, demo, launcher, accounts, sessions };
    } catch (error) {
      console.error(error);
      return { at: Date.now(), demo, error: `セッションの状態を読めませんでした（${error.code ?? error.name}）` };
    }
  };
  const tick = () => {
    const data = snapshot();
    const body = JSON.stringify({ ...data, at: 0 });
    // 変化がない時も at だけは送り、画面側が「止まっていない」ことを確かめられるようにする。
    const event = body === last ? `event: alive\ndata: ${data.at}\n\n` : `event: board\ndata: ${JSON.stringify(data)}\n\n`;
    last = body;
    for (const response of clients) response.write(event);
  };

  const server = createServer((request, response) => {
    answer(request, response).catch((error) => {
      // 形の崩れた要求などで、サーバーごと止まらないようにする。
      if (error.code !== 'ERR_INVALID_URL') console.error(error);
      if (!response.headersSent) response.writeHead(error.code === 'ERR_INVALID_URL' ? 400 : 500);
      response.end();
    });
  });

  async function answer(request, response) {
    for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
    // DNS リバインディング対策: 自分宛ての Host だけを受ける。
    const host = (request.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== 'localhost' && host !== HOST) return response.writeHead(403).end();
    const { pathname } = new URL(request.url, `http://${HOST}`);
    // localhost は IPv6 の ::1 にもつながり、そちらは別のプログラムが待ち受けられる。合言葉を預ける画面は 127.0.0.1 だけで開く。
    if (host === 'localhost') {
      const port = /:\d+$/.exec(request.headers.host)?.[0] ?? '';
      return pathname === '/' ? response.writeHead(302, { Location: `http://${HOST}${port}/` }).end() : response.writeHead(403).end();
    }
    if (reply && (pathname === '/api/screen' || pathname === '/api/send')) {
      const [status, body] = await reply.handle(request, pathname).then((result) => [200, result], (error) => {
        if (!error.status) console.error(error);
        return [error.status ?? 500, { error: error.status ? error.message : '送れませんでした。サーバーの記録を確かめてください' }];
      });
      return response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    }
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();

    if (pathname === '/api/board') {
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(snapshot()));
    }
    if (pathname === '/api/stream') {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write(`event: board\ndata: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(response);
      timer ??= setInterval(tick, interval);
      request.on('close', () => {
        clients.delete(response);
        if (clients.size === 0) {
          clearInterval(timer);
          timer = null;
        }
      });
      return undefined;
    }
    const name = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!FILES.has(name)) return response.writeHead(404).end();
    const body = await readFile(join(PUBLIC, name));
    return response.writeHead(200, { 'Content-Type': `${TYPES[extname(name)]}; charset=utf-8` }).end(body);
  }
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT ?? (demo ? 8083 : 8082));
  const board = demo
    ? (await import('./lib/sample.mjs')).sampleBoard(Date.now(), process.argv.includes('--many') ? 20 : undefined)
    : new Board({ stepsDir: stateDir() });
  const logDir = demo ? board.stepsDir : stateDir();
  const reply = new Reply({ board, terminal: board.terminal, key: demo ? 'demo' : loadKey(logDir), logDir });
  createApp(board, { demo, reply }).listen(port, HOST, () => {
    console.log(`http://${HOST}:${port}${demo ? '（見本データ）' : ''}`);
  });
}

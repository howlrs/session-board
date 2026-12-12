import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Board } from './lib/board.mjs';
import { stateDir } from './lib/steps.mjs';

const HOST = '127.0.0.1';
const PUBLIC = join(fileURLToPath(new URL('.', import.meta.url)), 'public');
const FILES = new Set(['index.html', 'app.js', 'style.css', 'tokens.css', 'base.css', 'favicon.svg']);
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };
const HEADERS = {
  'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
};

/** board.read() の結果を 1 秒ごとに見て、変わった時だけ開いている画面へ送る。 */
export function createApp(board, { demo = false, interval = 1000 } = {}) {
  const clients = new Set();
  let timer = null;
  let last = '';

  const snapshot = () => {
    try {
      const { at, accounts, sessions } = board.read();
      return { at, demo, accounts, sessions };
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

  const server = createServer(async (request, response) => {
    for (const [name, value] of Object.entries(HEADERS)) response.setHeader(name, value);
    // DNS リバインディング対策: 自分宛ての Host だけを受ける。
    const host = (request.headers.host ?? '').replace(/:\d+$/, '');
    if (host !== 'localhost' && host !== HOST) return response.writeHead(403).end();
    if (request.method !== 'GET') return response.writeHead(405, { Allow: 'GET' }).end();

    const { pathname } = new URL(request.url, `http://${HOST}`);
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
  });
  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const demo = process.argv.includes('--demo');
  const port = Number(process.env.PORT ?? (demo ? 8083 : 8082));
  const board = demo
    ? (await import('./lib/sample.mjs')).sampleBoard(Date.now(), process.argv.includes('--many') ? 20 : undefined)
    : new Board({ stepsDir: stateDir() });
  createApp(board, { demo }).listen(port, HOST, () => {
    console.log(`http://localhost:${port}${demo ? '（見本データ）' : ''}`);
  });
}

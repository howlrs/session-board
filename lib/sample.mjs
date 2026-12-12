// 架空のセッションで ~/.claude と同じ形のフォルダを作る。--demo とテストの両方で使う。
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board } from './board.mjs';
import { parseChoices } from './choices.mjs';
import { writeSteps } from './steps.mjs';

const MIN = 60_000;
const bash = (description, command = '') => ({ name: 'Bash', input: { description, command } });
const many = (count, make) => Array.from({ length: count }, (_, i) => make(i));

export const ACCOUNTS = { main: 'aaaaaaaa-0000-4000-8000-000000000001', second: 'bbbbbbbb-0000-4000-8000-000000000002' };
const MODEL = 'claude-opus-5-5';
let messageCount = 0;

/** 使用量の付いた応答。会話が進むほど、読み直すキャッシュが増える。 */
export const reply = (timestamp, turn, message, model = MODEL) => ({
  type: 'assistant', timestamp,
  message: {
    id: `msg_sample_${messageCount += 1}`, model, ...message,
    usage: { input_tokens: 2, output_tokens: 700 + turn * 40, cache_creation_input_tokens: 3000, cache_read_input_tokens: 24_000 + turn * 3700 },
  },
});

/** 1 セッション分の会話ログ。ops は始めから終わりまで等間隔に並べる。 */
export function logLines({ request, requestAt, ops = [], lastOpen = false, say, sayAt, ended = false, recap, recapAt, account = ACCOUNTS.main }) {
  const iso = (time) => new Date(time).toISOString();
  const lines = [{ type: 'session-owner', accountUuid: account, via: 'login' }, { type: 'user', origin: { kind: 'human' }, timestamp: iso(requestAt), message: { role: 'user', content: request } }];
  const until = sayAt ?? requestAt + ops.length * MIN;
  ops.forEach((op, i) => {
    const at = requestAt + ((until - requestAt) * (i + 1)) / (ops.length + 1);
    const id = `op-${i}`;
    lines.push(reply(iso(at), i, { stop_reason: 'tool_use', content: [{ type: 'tool_use', id, ...op }] }));
    if (!(lastOpen && i === ops.length - 1)) {
      lines.push({ type: 'user', timestamp: iso(at + 900), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '' }] } });
    }
  });
  if (say) lines.push(reply(iso(sayAt), ops.length, { stop_reason: ended ? 'end_turn' : 'tool_use', content: [{ type: 'text', text: say }] }));
  if (recap) lines.push({ type: 'system', subtype: 'away_summary', timestamp: iso(recapAt), content: recap });
  return lines;
}

export function makeHome(now, sessions) {
  const root = mkdtempSync(join(tmpdir(), 'session-board-'));
  const claudeDir = join(root, '.claude');
  const stepsDir = join(root, 'steps');
  mkdirSync(join(claudeDir, 'sessions'), { recursive: true });
  writeFileSync(join(root, '.claude.json'), JSON.stringify({
    oauthAccount: { accountUuid: ACCOUNTS.main, emailAddress: 'main@example.com', planDisplayName: 'Max', organizationRateLimitTier: 'default_claude_max_20x' },
    knownAccounts: { [ACCOUNTS.main]: { emailAddress: 'main@example.com' }, [ACCOUNTS.second]: { emailAddress: 'second@example.com' } },
  }));
  sessions.forEach((session, index) => {
    const pid = 1000 + index;
    const sessionId = `sample-session-${index}`;
    const cwd = `${root}/workspace/${session.place}`;
    const project = join(claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'));
    mkdirSync(project, { recursive: true });
    writeFileSync(join(claudeDir, 'sessions', `${pid}.json`), JSON.stringify({
      pid, sessionId, cwd, procStart: '1', startedAt: now - 5 * 60 * MIN, name: session.title,
      status: session.status, statusUpdatedAt: session.since, bridgeSessionId: session.bridge,
    }));
    if (session.log) {
      writeFileSync(join(project, `${sessionId}.jsonl`), `${logLines(session.log).map((line) => JSON.stringify(line)).join('\n')}\n`);
    }
    if (session.helpers) {
      const dir = join(project, sessionId, 'subagents');
      mkdirSync(dir, { recursive: true });
      session.helpers.forEach((helper, i) => {
        writeFileSync(join(dir, `agent-${i}.meta.json`), JSON.stringify(helper));
        const log = join(dir, `agent-${i}.jsonl`);
        const turns = many(8, (turn) => reply(new Date(now - MIN).toISOString(), turn, { stop_reason: 'tool_use', content: [] }, 'claude-haiku-5-5'));
        writeFileSync(log, `${turns.map((line) => JSON.stringify(line)).join('\n')}\n`);
        utimesSync(log, now / 1000, now / 1000);
      });
    }
    if (session.steps) writeSteps(stepsDir, sessionId, session.steps, session.steps.at ?? now - 2 * MIN);
  });
  return { root, claudeDir, stepsDir };
}

export function sampleSessions(now) {
  return [
    {
      title: '予約フォームの入力チェック', place: 'apps/booking', status: 'busy', since: now - 6 * MIN,
      log: {
        request: '予約フォームで、過去の日付や定員を超える人数が送れてしまいます。画面とAPIの両方で防いでください。',
        requestAt: now - 22 * MIN, sayAt: now - 6 * MIN, lastOpen: true,
        ops: [...many(9, () => bash('Read the form code')), ...many(6, () => bash('Add validation')),
          { name: 'AskUserQuestion', input: { questions: [{ question: '定員を超えた時は、送信を止めますか。それともキャンセル待ちとして受け付けますか。' }] } }],
      },
      steps: { steps: ['原因を調べる', 'APIで防ぐ', '画面で防ぐ', 'テストを通す'], current: 2 },
    },
    {
      title: '売上CSVの集計ずれ', place: 'tools/report', status: 'idle', since: now - 4 * MIN, bridge: 'session_sample',
      log: {
        request: '月次の合計が手計算と合いません。原因を探して直してください。', requestAt: now - 31 * MIN, sayAt: now - 4 * MIN, ended: true,
        ops: [...many(14, () => bash('Read the totals code')), ...many(4, () => bash('Fix the blank cell handling')), ...many(3, () => bash('Run tests', 'npm test'))],
        say: '原因は、空欄の行を0円として数えていたことでした。直して、3か月分の合計が手計算と一致することを確かめました。',
        recap: '月次の合計のずれを直し、3か月分で一致を確認しました。次は、過去の帳票も出し直すかどうかを決めてください。', recapAt: now - MIN,
      },
      steps: { steps: ['ずれる行を見つける', '集計を直す', '3か月分で確かめる'], current: 3, at: now - 5 * MIN },
    },
    {
      title: '検索画面の読み込みを速くする', place: 'apps/catalog', status: 'busy', since: now - 18 * MIN, bridge: 'session_sample',
      log: {
        request: '検索画面の最初の表示が遅いので、原因を調べて速くしてください。', requestAt: now - 41 * MIN, sayAt: now - 2 * MIN,
        ops: [...many(16, () => bash('Read the loader')), ...many(12, () => ({ name: 'Edit', input: { file_path: 'loader.ts' } })), bash('Run the test suite', 'npm test')], lastOpen: true,
        say: '使っていない部品の読み込みを後回しにしました。表示が崩れていないか、試験を流して確かめます。',
      },
      steps: { steps: ['遅い箇所を測る', '直し方を決める', '読み込みを分ける', '試験を通す', '前後の速さを比べる'], current: 3 },
    },
    {
      title: '問い合わせメールの分類', place: 'tools/inbox', status: 'busy', since: now - 9 * MIN,
      log: {
        account: ACCOUNTS.second,
        request: '問い合わせを5つの種類に分けて、種類ごとの件数を出してください。', requestAt: now - 9 * MIN, sayAt: now - 3 * MIN,
        ops: [...many(11, () => bash('Read sample messages')), bash('Write the category rules'), ...many(3, () => bash('Count messages by category'))], lastOpen: true,
        say: '分類の基準を決めました。2つに当てはまるものが残るので、担当を分けて読み直しています。',
      },
      helpers: [{ description: '前半の問い合わせを読む' }, { description: '後半の問い合わせを読む' }, { description: '基準を確かめる', finished: true }],
    },
    {
      title: '説明図の作り直し', place: 'docs/figures', status: 'shell', since: now - 12 * MIN,
      log: {
        request: '構成図を新しい名前に合わせて作り直してください。', requestAt: now - 26 * MIN, sayAt: now - 12 * MIN, ended: true,
        ops: [...many(5, () => bash('Read the figure sources')), ...many(7, () => bash('Update figure labels')), bash('Render all figures')],
        say: '図を書き出す処理を裏で動かしています。終わったら新旧を見比べます。',
      },
    },
    { title: '新しいセッション', place: 'apps/booking', status: 'idle', since: now - 30_000 },
    {
      title: '依存パッケージの更新', place: 'apps/catalog', status: 'idle', since: now - 5 * 60 * MIN,
      log: {
        request: '依存パッケージを新しくしてください。', requestAt: now - 6 * 60 * MIN, sayAt: now - 5 * 60 * MIN, ended: true,
        ops: [...many(6, () => bash('List outdated packages')), ...many(5, () => bash('Update packages')), ...many(4, () => bash('Run tests', 'npm test')), bash('Commit the update', 'git commit -m x')],
        say: '更新してコミットしました。大きな版の更新が1つ残っています。',
        recap: '依存パッケージの更新は済み、コミットしました。次は、残した大きな版の更新を進めるかどうかを決めてください。', recapAt: now - 4.9 * 60 * MIN,
      },
    },
  ];
}

// たくさん開いた時の見え方を確かめるため、見本を名前だけ変えて count 件まで繰り返す。
function repeated(now, count) {
  const base = sampleSessions(now);
  return many(count, (i) => {
    const session = base[i % base.length];
    const round = Math.floor(i / base.length);
    return round ? { ...session, title: `${session.title} その${round + 1}`, since: session.since - round * 7 * MIN } : session;
  });
}

const LINE = '─'.repeat(80);
const IDLE = `${LINE}\n❯ \n${LINE}\n  ⏸ manual mode on`;
const QUESTION = `${LINE}
  Ask · 定員

  定員を超えた時は、送信を止めますか。それともキャンセル待ちとして受け付けますか。

  ❯ 1. 送信を止める
       満席と表示し、別の日を選んでもらう
    2. キャンセル待ちで受け付ける
       空きが出たら、順に連絡する
    3. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel`;

/** 端末の代わり。実際には何も動かさず、送られた内容を sent に残す。 */
export class SampleTerminal {
  constructor() {
    this.sent = [];
    this.screens = new Map();
  }

  // 1 番目の見本と 3 番目の見本だけ、画面から返答できることにする。
  paneOf({ pid }) {
    return [0, 2].includes((pid - 1000) % 7) ? { socket: '', id: '%0' } : null;
  }

  async screen({ pid }) {
    return this.screens.get(pid) ?? ((pid - 1000) % 7 === 0 ? QUESTION : IDLE);
  }

  async send(entry, message) {
    const choices = parseChoices(await this.screen(entry));
    this.sent.push(message);
    const said = message.text ?? choices?.items[message.choose]?.label ?? message.key;
    this.screens.set(entry.pid, `❯ ${said}\n\n● 見本なので、ここで止まります\n\n${IDLE}`);
  }
}

// 見本では本物の Codex や agy の記録を読まず、問い合わせもしない。
const sampleOthers = (now) => {
  const hours = (count) => now + count * 60 * MIN;
  const account = (service, plan, today, models, limits) => ({ id: service, service, name: null, plan, live: 0, today, models, limits, error: null, pools: [...new Set(limits.map(({ pool }) => pool))] });
  return { read: () => [
    account('Codex', 'plus', { output: 215_900, input: 2_255_500, cacheRead: 44_828_600 }, { 'gpt-6.2-sol': { output: 215_900, input: 2_255_500, cacheRead: 44_828_600 } },
      [{ pool: '全体', window: 'short', used: 34, resetsAt: hours(3) }, { pool: '全体', window: 'long', used: 44, resetsAt: hours(38) }]),
    account('agy', null, { output: 18_000, input: 96_000, cacheRead: 410_000 }, { 'gemini-4-neon-high': { output: 18_000, input: 96_000, cacheRead: 410_000 } }, [
      { pool: 'Gemini', window: 'long', used: 92, resetsAt: hours(25) }, { pool: 'Gemini', window: 'short', used: 0, resetsAt: hours(2), reset: true },
      { pool: 'Claude/GPT', window: 'long', used: 50, resetsAt: hours(150) }, { pool: 'Claude/GPT', window: 'short', used: 0, resetsAt: null },
    ]),
  ] };
};

export function sampleBoard(now = Date.now(), count = 7) {
  const { root, claudeDir, stepsDir } = makeHome(now, repeated(now, count));
  const limits = { read: () => ({ error: null, limits: [
    { pool: '全体', window: 'short', used: 41, resetsAt: now + 2 * 60 * MIN },
    { pool: '全体', window: 'long', used: 70, resetsAt: now + 62 * 60 * MIN },
    { pool: 'Fable', window: 'long', used: 93, resetsAt: now + 62 * 60 * MIN },
  ] }) };
  return new Board({ claudeDir, stepsDir, isAlive: () => true, home: root, limits, others: sampleOthers(now), terminal: new SampleTerminal() });
}

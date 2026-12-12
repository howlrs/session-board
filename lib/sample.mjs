// 架空のセッションで ~/.claude と同じ形のフォルダを作る。--demo とテストの両方で使う。
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Board } from './board.mjs';
import { parseChoices } from './choices.mjs';
import { writeSteps } from './steps.mjs';

const MIN = 60_000;
const bash = (description, command = '') => ({ name: 'Bash', input: { description, command } });
// 操作の説明文は、実際の記録と同じく英語にする（段の推定が英語の動詞を見るため）。
const LOOK = ['Read the entry point', 'Search for callers', 'Show recent errors', 'Compare the two versions', 'Trace the slow request', 'List affected files', 'Inspect the schema'];
const MAKE = ['handler.ts', 'form.tsx', 'schema.ts', 'client.ts', 'styles.css', 'queue.ts'].map((file) => ({ name: 'Edit', input: { file_path: `src/${file}` } }));
const CHECK = [['Run the unit tests', 'npm test'], ['Type-check the package', 'npx tsc --noEmit'], ['Verify the rendered page', ''], ['Run the linter', 'npx eslint .']];
/** 調べる、作る、確かめるを、行きつ戻りつしながら進めた操作の並び。 */
const work = (look, make, check) => [
  ...many(Math.ceil(look * 0.8), (i) => bash(LOOK[i % LOOK.length])),
  ...many(Math.ceil(make / 2), (i) => MAKE[i % MAKE.length]),
  ...many(look - Math.ceil(look * 0.8), (i) => bash(LOOK[(i + 3) % LOOK.length])),
  ...many(Math.floor(make / 2), (i) => MAKE[(i + 2) % MAKE.length]),
  ...many(check, (i) => bash(...CHECK[i % CHECK.length])),
];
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
      lines.push({ type: 'user', timestamp: iso(at + (2 + ((i * 7) % 23)) * 1000), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: '' }] } });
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
        const turns = many(helper.turns ?? 8, (turn) => reply(new Date(now - MIN).toISOString(), turn, { stop_reason: 'tool_use', content: [] }, helper.model ?? 'claude-haiku-5-5'));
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
      title: '予約フォームの入力チェック', place: 'apps/booking', status: 'busy', since: now - 6 * MIN, screen: 'question',
      log: {
        request: '予約フォームで、過去の日付や定員を超える人数が送れてしまいます。画面とAPIの両方で防いでください。',
        requestAt: now - 22 * MIN, sayAt: now - 6 * MIN, lastOpen: true,
        ops: [...work(9, 6, 0),
          { name: 'AskUserQuestion', input: { questions: [{ question: '定員を超えた時は、送信を止めますか。それともキャンセル待ちとして受け付けますか。' }] } }],
      },
      steps: { steps: ['原因を調べる', 'APIで防ぐ', '画面で防ぐ', 'テストを通す'], current: 2 },
    },
    {
      title: '売上CSVの集計ずれ', place: 'tools/report', status: 'idle', since: now - 4 * MIN, bridge: 'session_sample',
      log: {
        request: '月次の合計が手計算と合いません。原因を探して直してください。', requestAt: now - 31 * MIN, sayAt: now - 4 * MIN, ended: true,
        ops: work(14, 4, 3),
        say: '原因は、空欄の行を0円として数えていたことでした。直して、3か月分の合計が手計算と一致することを確かめました。',
        recap: '月次の合計のずれを直し、3か月分で一致を確認しました。次は、過去の帳票も出し直すかどうかを決めてください。', recapAt: now - MIN,
      },
      steps: { steps: ['ずれる行を見つける', '集計を直す', '3か月分で確かめる'], current: 3, at: now - 5 * MIN },
    },
    {
      title: '検索画面の読み込みを速くする', place: 'apps/catalog', status: 'busy', since: now - 18 * MIN, bridge: 'session_sample', screen: 'working',
      log: {
        request: '検索画面の最初の表示が遅いので、原因を調べて速くしてください。', requestAt: now - 41 * MIN, sayAt: now - 2 * MIN,
        ops: work(16, 12, 1), lastOpen: true,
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
        ops: work(5, 7, 1),
        say: '図を書き出す処理を裏で動かしています。終わったら新旧を見比べます。',
      },
    },
    { title: '新しいセッション', place: 'apps/booking', status: 'idle', since: now - 30_000 },
    {
      title: '依存パッケージの更新', place: 'apps/catalog', status: 'idle', since: now - 5 * 60 * MIN,
      log: {
        request: '依存パッケージを新しくしてください。', requestAt: now - 6 * 60 * MIN, sayAt: now - 5 * 60 * MIN, ended: true,
        ops: [...work(6, 5, 4), bash('Commit the update', 'git commit -m x')],
        say: '更新してコミットしました。大きな版の更新が1つ残っています。',
        recap: '依存パッケージの更新は済み、コミットしました。次は、残した大きな版の更新を進めるかどうかを決めてください。', recapAt: now - 4.9 * 60 * MIN,
      },
    },
  ];
}

/** たくさん開いた時の見え方を確かめるための、残り 13 件。 */
function moreSessions(now) {
  const session = ([title, place, state, minutes, request, say, ops, steps], extra = {}) => ({
    title, place, status: state === 'blocked' ? 'waiting' : state === 'working' ? 'busy' : 'idle', since: now - minutes * MIN, ...extra,
    log: { request, requestAt: now - (minutes + 14) * MIN, sayAt: now - Math.min(minutes, 3) * MIN - (state === 'done' ? (minutes - 3) * MIN : 0), ended: state === 'done', ops, lastOpen: state !== 'done', say },
    ...(steps && { steps: { steps: steps[0], current: steps[1] } }),
  });
  return [
    session(['通知メールの文面を直す', 'services/mail', 'blocked', 2, '通知メールの言い回しが硬いので、読みやすくしてください。', '件名は直しました。本文に載せる項目を確かめさせてください。', [...work(6, 3, 0), { name: 'AskUserQuestion', input: { questions: [{ question: '本文に載せる項目はどれですか。' }] } }],
      [['今の文面を読む', '件名を直す', '本文を直す', '送信を試す'], 2]], { screen: 'multi' }),
    session(['古いログの整理', 'infra/storage', 'blocked', 4, '90日より古いログを消して、容量を空けてください。', '対象は 1,240 件、合わせて 38 GB でした。消す前に確認します。', [...work(8, 2, 1), bash('Delete log files older than 90 days', "find logs/ -name '*.log' -mtime +90 -delete")],
      [['対象を数える', '控えを取る', '消す', '空きを確かめる'], 2]], { screen: 'permission' }),
    session(['会員画面の作り替え', 'apps/admin', 'blocked', 9, '会員一覧の画面を、検索しやすい形に作り替える計画を立ててください。', '計画ができました。進めてよいか見てください。', work(19, 0, 0)], { screen: 'plan' }),
    session(['画像の一括変換', 'tools/images', 'working', 7, '商品画像を WebP に変えて、容量を減らしてください。', '変換後の見た目を 20 枚で比べています。差はほとんどありません。', work(5, 8, 3),
      [['元の画像を数える', '変換を試す', '全体を変換する', '見た目を比べる'], 3]]),
    session(['検索の同義語を足す', 'services/search', 'working', 12, '「スマホ」と「携帯電話」で同じ結果が出るようにしてください。', '同義語の表を作りました。検索結果が増えすぎないかを見ています。', work(9, 7, 2),
      [['今の結果を見る', '同義語を足す', '結果を比べる'], 2]]),
    session(['ログイン画面の表示崩れ', 'mobile/app', 'working', 3, '小さい端末で、ログインのボタンが画面の外に出ます。直してください。', '余白の指定が原因でした。幅の狭い端末に合わせて直しています。', work(7, 4, 0),
      [['再現させる', '直す', '3 つの端末で確かめる'], 1]]),
    session(['配送料の計算を見直す', 'services/cart', 'working', 21, '離島の配送料が合っていないようです。調べて直してください。', '料金表の更新日が 1 か月ずれていました。過去の注文への影響を調べています。', work(15, 3, 2),
      [['料金表を確かめる', '計算を直す', '過去の注文を調べる', '報告をまとめる'], 2]], { helpers: [{ description: '過去の注文を調べる', model: 'claude-fable-5-2', turns: 18 }] }),
    session(['週次レポートの自動化', 'data/report', 'working', 16, '毎週手で作っている売上レポートを、自動で作れるようにしてください。', '集計はできました。グラフの体裁を整えています。', work(6, 11, 2)]),
    session(['手順書の英訳', 'docs/guide', 'done', 8, '導入手順書を英語にしてください。', '英訳が終わりました。画面の名前は英語版の表記にそろえています。', work(4, 9, 2),
      [['用語を決める', '訳す', '読み直す'], 3]], { bridge: 'session_sample' }),
    session(['バックアップの復元テスト', 'infra/backup', 'done', 26, '昨日のバックアップから戻せるか試してください。', '3 分 40 秒で戻せました。件数も元と一致しています。', work(5, 1, 6),
      [['控えを選ぶ', '別の場所へ戻す', '件数を比べる'], 3]]),
    session(['クーポン機能の調査', 'apps/booking', 'done', 47, 'クーポンを付けるとしたら、どこを変えることになるか調べてください。', '変える場所は 4 か所です。いちばん手間がかかるのは、取り消した時の戻し方です。', work(23, 0, 0)]),
    session(['テストの実行を速くする', 'tools/ci', 'done', 190, 'テストに 12 分かかっています。短くしてください。', '並べて動かすようにして、12 分が 4 分になりました。', work(8, 6, 7),
      [['遅い順に並べる', '並列にする', '時間を比べる'], 3]]),
    session(['地図の表示を軽くする', 'mobile/app', 'done', 260, '地図を開くと固まることがあります。', '一度に描く印の数を減らして、止まらなくなりました。', work(11, 5, 3)]),
  ];
}

const LINE = '─'.repeat(88);
const DASH = '╌'.repeat(88);
const IDLE = `${LINE}\n❯ \n${LINE}\n  ⏸ manual mode on`;
/** 端末の画面。選択肢の並びは、2.1.346 の実物（test/screens/）と同じ形にする。 */
const SCREENS = {
  working: `❯ 検索画面の最初の表示が遅いので、原因を調べて速くしてください。

● 使っていない部品の読み込みを後回しにしました。
  表示が崩れていないか、試験を流して確かめます。

● Run the unit tests
  ⎿  $ npm test
     Running…

✻ Working… (2m 14s · esc to interrupt)

${IDLE}`,
  question: `❯ 予約フォームで、過去の日付や定員を超える人数が送れてしまいます。画面とAPIの両方で防いでください。

● APIの側は直しました。画面の側を直す前に、1 つ確かめさせてください。

${LINE}
  Ask · 定員

  定員を超えた時は、送信を止めますか。それともキャンセル待ちとして受け付けますか。

  ❯ 1. 送信を止める
       満席と表示し、別の日を選んでもらう
    2. キャンセル待ちで受け付ける
       空きが出たら、申し込みの順に連絡する
    3. Type something else

  ↑/↓ to navigate · enter to select · esc to cancel`,
  multi: `❯ 通知メールの言い回しが硬いので、読みやすくしてください。

● 件名は直しました。本文に載せる項目を確かめさせてください。

${LINE}
  Ask · 本文

  本文に載せる項目はどれですか。

  ❯ 1. [ ] 予約の日時
           日付、曜日、開始時刻
    2. [ ] 場所と地図
           住所と、地図を開くリンク
    3. [ ] 変更と取り消しの方法
           受付の期限と、手続きのリンク
    4. [ ] Type something else
       Submit

  ↑/↓ to navigate · space to toggle · esc to cancel`,
  permission: `❯ 90日より古いログを消して、容量を空けてください。

● 対象は 1,240 件、合わせて 38 GB でした。控えは取ってあります。

${LINE}
 Bash command

 Delete log files older than 90 days
${DASH}
 find logs/ -name '*.log' -mtime +90 -delete
${DASH}

 Do you want to proceed?
 ❯ 1. Yes
   2. Yes, and don't ask again for find commands in this project
   3. No

 esc to cancel`,
  plan: `${LINE}
   Ready to code?

   Here is Claude's plan:
  ${DASH}
   会員画面の作り替え

   1. 検索の条件を、画面の上にまとめる
   2. 一覧を 50 件ずつ読み込む
   3. よく使う条件を保存できるようにする
  ${DASH}
  ${LINE}
   Would you like to proceed?

   ❯ 1. Yes, and use auto mode
     2. Yes, manually approve edits
     3. Tell Claude what to change
        shift+tab to approve with this feedback

   ctrl+g to edit in VS Code · esc to cancel`,
};
const PLAN = `# 会員画面の作り替え

## ねらい
名前の一部、登録日、状態のどれからでも、3 回以内の操作で目当ての会員にたどり着けるようにします。

## 進め方
1. 検索の条件を、画面の上にまとめる
2. 一覧を 50 件ずつ読み込む
3. よく使う条件を保存できるようにする

## 確かめ方
- 1 万件の見本で、検索の結果が 1 秒以内に出る
- 今ある操作が、すべて新しい画面でもできる`;

/** 端末の代わり。実際には何も動かさず、送られた内容を sent に残し、見本のセッションを先へ進める。 */
export class SampleTerminal {
  constructor(claudeDir, screens) {
    this.claudeDir = claudeDir;
    this.sent = [];
    this.screens = new Map(screens);
  }

  paneOf({ pid }) {
    return this.screens.has(pid) ? { socket: '', id: '%0' } : null;
  }

  async screen({ pid }) {
    return this.screens.get(pid);
  }

  async send(entry, message) {
    this.sent.push(message);
    const screen = this.screens.get(entry.pid);
    const choices = parseChoices(screen);
    const item = choices?.items[message.choose];
    if (item?.number && item.checked !== null) {
      const line = new RegExp(`${item.number}\\. \\[.\\]`);
      this.screens.set(entry.pid, screen.replace(line, `${item.number}. [${item.checked ? ' ' : '✔'}]`));
      return;
    }
    const picked = choices?.items.filter(({ checked }) => checked).map(({ label }) => label).join('、');
    const answer = message.text ?? (item?.number ? item.label : picked) ?? message.key;
    this.screens.set(entry.pid, `❯ ${answer}\n\n● わかりました。続けます。\n\n✻ Working… (3s · esc to interrupt)\n\n${IDLE}`);
    this.resume(entry);
  }

  resume({ pid, cwd, sessionId }) {
    const at = Date.now();
    const file = join(this.claudeDir, 'sessions', `${pid}.json`);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), status: 'busy', statusUpdatedAt: at }));
    const log = join(this.claudeDir, 'projects', cwd.replace(/[^A-Za-z0-9]/g, '-'), `${sessionId}.jsonl`);
    const opened = readFileSync(log, 'utf8').trim().split('\n').flatMap((line) => JSON.parse(line).message?.content ?? []).findLast((block) => block.type === 'tool_use');
    const lines = [
      { type: 'user', timestamp: new Date(at).toISOString(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: opened?.id, content: '' }] } },
      reply(new Date(at).toISOString(), 12, { stop_reason: 'tool_use', content: [{ type: 'text', text: 'わかりました。いただいた答えで続けます。' }, { type: 'tool_use', id: `resumed-${at}`, name: 'Edit', input: { file_path: 'src/form.tsx' } }] }),
    ];
    appendFileSync(log, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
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
  const base = sampleSessions(now);
  const sessions = count > base.length ? [...base, ...moreSessions(now)] : base;
  const plan = sessions.find(({ screen }) => screen === 'plan');
  if (plan) plan.log = { ...plan.log, ops: [...plan.log.ops, { name: 'ExitPlanMode', input: { plan: PLAN } }] };
  const { root, claudeDir, stepsDir } = makeHome(now, sessions);
  const limits = { read: () => ({ error: null, limits: [
    { pool: '全体', window: 'short', used: 41, resetsAt: now + 2 * 60 * MIN },
    { pool: '全体', window: 'long', used: 70, resetsAt: now + 62 * 60 * MIN },
    { pool: 'Fable', window: 'long', used: 93, resetsAt: now + 62 * 60 * MIN },
  ] }) };
  return new Board({ claudeDir, stepsDir, isAlive: () => true, home: root, limits, others: sampleOthers(now), terminal: new SampleTerminal(claudeDir, sessions.flatMap(({ screen }, i) => (screen ? [[1000 + i, SCREENS[screen]]] : []))) });
}

import { makeReplies } from './reply.js';

const $ = (id) => document.getElementById(id);
const PHASES = ['look', 'make', 'check', 'ship'];
const PHASE_NAME = { look: '調べる', make: '作る', check: '確かめる', ship: '仕上げる' };
// 上の件数に使うまとまり。並びには使わない。
const GROUPS = [
  { key: 'yours', name: 'あなたの番', states: ['blocked', 'yours'] },
  { key: 'working', name: '作業中', states: ['working', 'background'] },
  { key: 'quiet', name: 'しばらく動きなし', states: ['quiet'] },
];
const STATE_NAME = {
  blocked: '返事待ち', yours: '応答済み', working: '作業中', background: '裏で実行中', quiet: '待機',
};
const STALE_AFTER = 6000; // サーバーは 1 秒ごとに知らせる。これより空いたら止まったとみなす

let board = null;
let heardAt = 0;
const opened = new Set(decodeURIComponent(location.hash.slice(1)).split(',').filter(Boolean));

/** 要素を作る。文字は必ず textContent で入れる（ログの中身を HTML として扱わない）。 */
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'text') node.textContent = value;
    else if (key === 'class') node.className = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  node.append(...children.filter(Boolean));
  return node;
}

const svgEl = (tag, attributes) => {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
};

function span(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}秒`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}時間${minutes % 60}分`;
  return `${Math.floor(hours / 24)}日`;
}

/** 1234 → 1,234 / 123456 → 12.3万 / 1236222626 → 12.4億 */
function amount(tokens) {
  if (tokens < 1e4) return tokens.toLocaleString('ja-JP');
  const [value, unit] = tokens < 99_995_000 ? [tokens / 1e4, '万'] : [tokens / 1e8, '億'];
  return value.toLocaleString('ja-JP', { maximumFractionDigits: value < 100 ? 1 : 0 }) + unit;
}
const modelName = (model) => model.replace(/^claude-/, '');
const modelList = (models) => Object.entries(models).filter(([, { output }]) => output > 0).sort(([a], [b]) => a.localeCompare(b))
  .map(([model, { output }]) => `${modelName(model)} ${amount(output)}`).join('、');

/** 経過時間。1 秒ごとに clock() が書き直す。 */
const elapsed = (since, after = '') => el('span', { class: 'time', 'data-since': since, 'data-after': after });
function clock() {
  for (const node of document.querySelectorAll('[data-since]')) {
    const text = span(Date.now() - Number(node.dataset.since)) + node.dataset.after;
    if (node.textContent !== text) node.textContent = text;
  }
  const silent = Date.now() - heardAt;
  const stale = heardAt > 0 && silent > STALE_AFTER;
  document.body.classList.toggle('stale', stale);
  const text = !heardAt ? '接続しています' : stale ? `更新が${span(silent)}止まっています。表示は古い内容です` : '1秒ごとに更新';
  if ($('link').textContent !== text) $('link').textContent = text;
}

// Markdown の印だけ落として、ふつうの文として読めるようにする。
const plain = (text) => text
  .replace(/```[\s\S]*?(```|$)/g, ' ')
  .replace(/^\s*\|.*$/gm, '')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/^\s*(#{1,6}|[-*]|\d+\.)\s+/gm, '')
  .replace(/\*\*|`/g, '')
  .replace(/\s*\n+\s*/g, ' ')
  .trim();

/** 操作の並び。縦の段が工程、横が依頼の始めから今まで。 */
function trail(session) {
  const cells = 48;
  const svg = svgEl('svg', { viewBox: `0 0 ${cells * 5} 24`, class: 'trail', role: 'img', 'aria-label':
    `操作の内訳の推定。${PHASES.map((phase) => `${PHASE_NAME[phase]}${session.phaseCount[phase]}`).join('、')}` });
  PHASES.forEach((_, lane) => svg.append(svgEl('line', { x1: 0, x2: cells * 5, y1: lane * 6 + 3, y2: lane * 6 + 3, class: 'lane' })));
  session.trail.forEach((lane, i) => {
    const latest = i === session.trail.length - 1 && session.state === 'working';
    svg.append(svgEl('rect', { x: i * 5, y: lane * 6 + 1, width: 4, height: 4, class: latest ? 'mark latest' : 'mark' }));
  });
  return svg;
}

function progress(session) {
  const { steps, recap } = session;
  const cell = el('div', { class: 'cell' });
  if (steps) {
    const total = steps.steps.length;
    const done = steps.current === total;
    cell.append(
      el('p', { class: 'step' },
        el('span', { class: 'fraction', text: `${done ? total : steps.current + 1}/${total}` }),
        el('span', { text: done ? 'すべての工程が完了' : steps.steps[steps.current] })),
      el('div', { class: 'segments', 'aria-hidden': 'true' },
        ...steps.steps.map((_, i) => el('i', { class: i < steps.current ? 'done' : i === steps.current ? 'current' : '' }))),
    );
  }
  if (session.trail.length) {
    cell.append(trail(session));
    if (!steps) cell.append(el('p', { class: 'guess', text: `${PHASE_NAME[session.phase]}（推定）` }));
    cell.append(el('p', { class: 'meta' },
      el('span', { text: `${steps ? '' : '工程の申告なし。'}直近は${PHASE_NAME[session.phase]}操作が中心（推定）、計${session.opCount}回` })));
  } else if (!steps) {
    cell.append(el('p', { class: 'meta', text: session.request ? 'まだ操作はありません' : 'まだ依頼がありません' }));
  }
  if (recap && session.state !== 'working') cell.append(el('p', { class: 'recap', text: plain(recap.text) }));
  return el('td', { class: steps ? 'progress declared' : 'progress', 'data-label': '進み具合' }, cell);
}

function now(session) {
  const { state, running, helpers, question } = session;
  const say = session.says.at(-1);
  const cell = el('div', { class: 'cell' });
  const unit = state === 'working' || state === 'background' ? '' : '前から';
  cell.append(el('p', { class: 'state' }, el('span', { class: 'chip', text: session.request ? STATE_NAME[state] : '依頼前' }), elapsed(session.since, unit)));
  if (state === 'blocked') {
    cell.append(el('p', { class: 'say', text: question ?? (running.length ? `確認待ち: ${running.at(-1).label}` : '端末で確認を求めています') }));
  } else if (say) {
    cell.append(el('p', { class: 'say', text: plain(say.text) }));
  }
  const op = running.at(-1);
  if (op && state === 'working') cell.append(el('p', { class: 'op' }, el('span', { class: 'label', text: op.label }), elapsed(op.at)));
  if (helpers.length) cell.append(el('p', { class: 'op' }, el('span', { class: 'label', text: `sub-agent ${helpers.length}件: ${helpers.join('、')}` })));
  return el('td', { class: 'now', 'data-label': 'いま' }, cell);
}

/** 右ぞろえの数の列。 */
const numberCell = (label, value) => el('td', { class: 'num', 'data-label': label }, el('span', { class: 'figure', text: value === null ? '–' : amount(value) }));
const tokens = ({ usage }) => [
  numberCell('今日の出力', usage.context === null ? null : usage.today.output),
  numberCell('文脈', usage.context),
];

const accountName = (id) => board.accounts.find((account) => account.id === id)?.name;

const clockTime = (time) => {
  const date = new Date(time);
  const at = `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`;
  return date.toDateString() === new Date().toDateString() ? at : `${date.getMonth() + 1}/${date.getDate()} ${at}`;
};

/** 残り枠の使用率。棒、数、期限を決まった位置に置く。9 割を超えたら色を変える。 */
function gauge(label, limit) {
  const cell = el('td', { 'data-label': label });
  if (!limit) {
    cell.append(el('span', { class: 'meta', text: '–' }));
    return cell;
  }
  const { used, resetsAt, reset } = limit;
  cell.append(el('div', { class: Math.round(used) >= 90 ? 'gauge tight' : 'gauge' },
    el('meter', { class: 'graph', min: 0, max: 100, value: used, 'aria-label': `${label}の使用率` }),
    el('span', { class: 'figure', text: `${Math.round(used)}%` }),
    el('span', { class: 'meta' }, ...(reset ? ['リセット済み'] : resetsAt && used > 0 ? [el('span', { class: 'visually-hidden', text: 'リセットは ' }), clockTime(resetsAt)] : []))));
  return cell;
}

const usedBy = (models, matches) => Object.entries(models).filter(([model]) => matches(model.toLowerCase()))
  .reduce((sum, [, used]) => ({ output: sum.output + used.output, input: sum.input + used.input, cacheRead: sum.cacheRead + used.cacheRead }), { output: 0, input: 0, cacheRead: 0 });

/** 1 つの枠を 1 行にする。枠の対象が一部のモデルなら、量もそのモデルの分だけを出す。 */
function accountRows({ service, name, plan, live, today, models, limits, error, pools }) {
  const row = (kind, first, target, note, cells, used, count) => el('tr', { class: kind },
    el('th', { scope: 'row' }, el('div', { class: 'cell' },
      el('span', { class: 'service' }, ...(first ? [el('b', { text: service }), ' ', plan && el('span', { class: 'meta', text: plan })].filter(Boolean) : [el('span', { class: 'visually-hidden', text: service })])),
      el('span', { class: 'target', title: note }, el('span', { text: target }), ' ', note && el('span', { class: 'meta', text: note })))),
    ...cells,
    numberCell('新しい入力', used.input), numberCell('キャッシュ読み', used.cacheRead), numberCell('今日の出力', used.output),
    el('td', { class: 'num', 'data-label': 'セッション' }, count > 0 && el('span', { class: 'figure', text: count })));
  const targets = [...new Set([...pools, ...limits.map(({ pool }) => pool)])];
  const of = (pool, window) => limits.find((limit) => limit.pool === pool && limit.window === window);
  return [
    ...targets.map((pool, i) => row(i ? 'pool' : 'pool first', i === 0, pool, i === 0 ? [error && '更新できず', name].filter(Boolean).join('、') || null : null,
      [gauge('5時間枠', of(pool, 'short')), gauge('週の枠', of(pool, 'long'))],
      pool === '全体' ? today : usedBy(models, (model) => pool.toLowerCase().split('/').some((word) => model.includes(word))), i === 0 ? live : 0)),
    ...Object.entries(models).sort(([a], [b]) => a.localeCompare(b)).map(([model, used]) =>
      row('model', false, modelName(model), null, [el('td'), el('td')], used, 0)),
  ];
}

function what(session) {
  const isOpen = opened.has(session.sessionId);
  // アカウントが 1 つだけの時は、上の欄を見れば分かるので行には出さない。
  const account = board.accounts.filter(({ service }) => service === 'Claude').length > 1 && session.usage.account && accountName(session.usage.account);
  return el('th', { class: 'what', scope: 'row' }, el('div', { class: 'cell' },
    el('button', { type: 'button', class: 'title', 'data-toggle': session.sessionId, 'aria-expanded': String(isOpen), text: session.title }),
    el('p', { class: 'place', text: session.place }),
    account && el('p', { class: 'owner', text: account }),
    session.request && el('p', { class: 'request', text: `依頼「${plain(session.request.text)}」` }),
  ));
}

function detail(session) {
  const { request, steps, recap, says, recentOps, link, usage } = session;
  const part = (name, ...children) => el('section', {}, el('h3', { text: name }), ...children);
  const cell = el('td', { colspan: 5 }, el('div', { class: 'parts' },
    request && part('直近の依頼', el('p', { class: 'full', text: request.text }), el('p', { class: 'meta' }, elapsed(request.at, '前'))),
    steps && part('申告された工程',
      el('ol', { class: 'plan' }, ...steps.steps.map((step, i) => el('li', {
        class: i < steps.current ? 'done' : i === steps.current ? 'current' : '',
        text: `${step}${i < steps.current ? '（済み）' : i === steps.current ? '（いま）' : ''}`,
      }))), el('p', { class: 'meta' }, elapsed(steps.updatedAt, '前に更新'))),
    says.length > 0 && part('経過（新しい順）', el('ol', { class: 'says full' }, ...says.toReversed().map((say) =>
      el('li', {}, elapsed(say.at, '前'), el('p', { class: 'words', text: say.text }))))),
    recap && part('離席時の要約', el('p', { class: 'full', text: recap.text }), el('p', { class: 'meta' }, elapsed(recap.at, '前'))),
    recentOps.length > 0 && part('直近の操作', el('ol', { class: 'ops' }, ...recentOps.toReversed().map((op) => el('li', {},
      el('span', { class: 'label', text: op.label }),
      el('span', { class: 'meta', text: op.phase ? PHASE_NAME[op.phase] : '分類なし' }),
      op.endedAt ? el('span', { class: 'time', text: span(op.endedAt - op.at) }) : elapsed(op.at, ' 実行中'))))),
    usage.context !== null && part('トークン（sub-agent を含む）',
      el('table', { class: 'usage' },
        el('thead', {}, el('tr', {}, el('td'), ...['出力', '新しい入力', 'キャッシュ読み'].map((text) => el('th', { scope: 'col', text })))),
        el('tbody', {}, ...[['今日', usage.today], ['始めから', usage.total]].map(([name, sum]) => el('tr', {}, el('th', { scope: 'row', text: name }),
          ...[sum.output, sum.input, sum.cacheRead].map((value) => el('td', { text: amount(value) })))))),
      el('p', { class: 'meta', text: `出力の内訳: ${modelList(usage.models)}` }),
      el('p', { class: 'meta', text: `アカウント: ${accountName(usage.account) ?? '記録なし'}` })),
    !session.sendable && part('この画面から返答するには', el('p', { text: 'いまの起動のしかたでは送れません。次の形で起動し直すと、ここに返答の欄が出ます。' }),
      el('code', { text: `${board.launcher} claude --resume` })),
    link && part('claude.ai で操作する', el('a', { href: link, target: '_blank', rel: 'noreferrer', text: 'このセッションを開く' })),
  ));
  return el('tr', { class: 'detail' }, cell);
}

const drawn = new Map(); // sessionId ごとに、描いた時の内容と行
let drawnAccounts = '';
let replies = null;

/** 1 セッション分の行。返答の欄は、書きかけを消さないため描き直さず、同じ要素を使い続ける。 */
function nodesOf(session) {
  const [row, detailRow] = rowsOf(session);
  if (!opened.has(session.sessionId)) return [row];
  return session.sendable ? [row, replies.rowFor(session), detailRow] : [row, detailRow];
}

/** 中身が変わった行だけ描き直す。読んでいる途中の詳細を毎秒作り直さないため。 */
function rowsOf(session) {
  const old = drawn.get(session.sessionId);
  const isOpen = opened.has(session.sessionId);
  const key = JSON.stringify([session, isOpen, board.accounts.map(({ id, name }) => [id, name])]);
  if (old?.key === key) return old.nodes;
  const nodes = [el('tr', { class: `row ${session.state}` }, what(session), progress(session), now(session), ...tokens(session))];
  if (isOpen) nodes.push(detail(session));
  const scrolled = [...(old?.nodes[1]?.querySelectorAll('.full') ?? [])].map((part) => part.scrollTop);
  requestAnimationFrame(() => {
    nodes[1]?.querySelectorAll('.full').forEach((part, i) => { part.scrollTop = scrolled[i] ?? 0; });
  });
  drawn.set(session.sessionId, { key, nodes });
  return nodes;
}

// 状態が変わっても行が動かないよう、作業ディレクトリ順に固定する。同じ場所では、先に開いたものが上。
const byPlace = (a, b) => a.place.localeCompare(b.place, 'ja', { numeric: true }) || a.startedAt - b.startedAt || a.pid - b.pid;

/** 子を nodes と同じ並びにする。すでに正しい位置にある要素は動かさない。 */
function place(parent, nodes) {
  const keep = new Set(nodes);
  for (const child of [...parent.children]) if (!keep.has(child)) parent.removeChild(child);
  nodes.forEach((node, i) => {
    if (parent.children[i] !== node) parent.insertBefore(node, parent.children[i] ?? null);
  });
}

function render() {
  const { sessions = [], accounts = [], error, demo } = board;
  replies ??= makeReplies(el, { demo: () => demo });
  const table = $('board');
  $('sample').hidden = !demo;
  $('notice').hidden = !(error || sessions.length === 0);
  table.hidden = !$('notice').hidden;
  $('accounts').hidden = accounts.length === 0;
  // 変わった時だけ作り直す。毎秒作り直すと、選んだ文字や読み上げの位置が外れる。
  const accountKey = JSON.stringify(accounts);
  if (accountKey !== drawnAccounts) $('account-rows').replaceChildren(...accounts.flatMap(accountRows));
  drawnAccounts = accountKey;
  if (!$('notice').hidden) {
    $('notice-title').textContent = error ? '読み取りに失敗しました' : '開いているセッションはありません';
    $('notice-body').textContent = error
      ? `${error}。~/.claude/sessions を読めるか確かめてください。1秒ごとに読み直しています。`
      : '端末で claude を起動すると、ここに並びます。';
    $('counts').replaceChildren();
    document.title = 'セッション一覧';
    return;
  }

  const focused = document.activeElement?.dataset?.toggle;
  const writing = document.activeElement?.dataset?.reply ? document.activeElement : null;
  const counts = [];
  $('loading')?.remove();
  for (const group of GROUPS) {
    const count = sessions.filter((session) => group.states.includes(session.state)).length;
    counts.push(el('span', { class: group.key }, `${group.name} `, el('b', { text: count })));
  }
  place($('rows'), sessions.toSorted(byPlace).flatMap(nodesOf));
  const ids = new Set(sessions.map((session) => session.sessionId));
  for (const id of drawn.keys()) {
    if (ids.has(id)) continue;
    drawn.delete(id);
    replies.close(id);
  }
  table.setAttribute('aria-busy', 'false');
  $('counts').replaceChildren(...counts);
  const yours = sessions.filter((session) => GROUPS[0].states.includes(session.state)).length;
  document.title = yours ? `(${yours}) セッション一覧` : 'セッション一覧';
  // 行を描き直すとフォーカスが外れるので、同じセッションの見出しへ戻す。
  if (focused && document.activeElement?.dataset?.toggle !== focused) {
    table.querySelector(`[data-toggle="${CSS.escape(focused)}"]`)?.focus();
  }
  if (writing?.isConnected && document.activeElement !== writing) writing.focus();
  clock();
}

$('board').addEventListener('click', (event) => {
  const id = event.target.closest('[data-toggle]')?.dataset.toggle;
  if (!id) return;
  if (!opened.delete(id)) opened.add(id);
  history.replaceState(null, '', opened.size ? `#${[...opened].join(',')}` : location.pathname);
  render();
});

// 見え方の切り替え。選んだ方をブラウザが覚える。
for (const name of ['dense', 'models']) {
  const key = `session-board:${name}`;
  const set = (on) => {
    document.body.classList.toggle(name, on);
    $(name).setAttribute('aria-pressed', String(on));
  };
  set(localStorage.getItem(key) === '1');
  $(name).addEventListener('click', () => {
    const on = !document.body.classList.contains(name);
    localStorage.setItem(key, on ? '1' : '0');
    set(on);
  });
}

const stream = new EventSource('/api/stream');
stream.addEventListener('board', (event) => {
  board = JSON.parse(event.data);
  heardAt = Date.now();
  render();
});
stream.addEventListener('alive', () => { heardAt = Date.now(); });
stream.addEventListener('error', () => { if (!heardAt) $('link').textContent = 'サーバーにつながりません。npm start で起動しているか確かめてください'; });
setInterval(clock, 1000);

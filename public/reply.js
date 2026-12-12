// 返答の欄。端末の写しと選択肢を 1 秒ごとに読み、文章・選択・キーを送る。
// 一覧の描き直しとは別に持ち、書きかけの文章と日本語変換を途切れさせない。
const KEY_STORE = 'session-board:key';
const EVERY = 1000;

export function makeReplies(el, { demo }) {
  const panels = new Map(); // sessionId → panel
  let key = demo() ? 'demo' : localStorage.getItem(KEY_STORE) ?? '';

  async function call(path, body) {
    const response = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Board-Key': key, ...(body && { 'Content-Type': 'application/json' }) },
      body: body && JSON.stringify(body),
    });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
    return result;
  }

  function open(session) {
    const id = session.sessionId;
    const ask = el('div', { class: 'ask', 'aria-live': 'polite' });
    const text = el('textarea', { id: `reply-${id}`, rows: 3, placeholder: '返答や次の依頼を書く', 'data-reply': id });
    const submit = el('button', { type: 'submit', class: 'primary', text: '送る' });
    const stop = el('button', { type: 'button', text: '止める（Esc）' });
    const note = el('p', { class: 'note', role: 'status' });
    const screen = el('pre', { class: 'screen', tabindex: 0, 'aria-label': '端末の写し' });
    const keys = el('div', { class: 'keys', role: 'group', 'aria-label': '端末へ送るキー' },
      ...[['Up', '↑'], ['Down', '↓'], ['Left', '←'], ['Right', '→'], ['Space', 'Space'], ['Tab', 'Tab'], ['Enter', 'Enter']].map(([name, face]) =>
        el('button', { type: 'button', 'data-key': name, text: face })));
    const form = el('form', { class: 'write' },
      el('label', { class: 'visually-hidden', for: `reply-${id}`, text: `「${session.title}」への返答` }),
      text, el('div', { class: 'send' }, submit, stop, el('span', { class: 'meta', text: 'Ctrl+Enter でも送れます' })));
    const unlock = el('form', { class: 'unlock' },
      el('label', { for: `key-${id}`, text: '返答には合言葉が要ります。端末で次を実行し、出た値を貼ってください（このブラウザで 1 回だけ）' }),
      el('code', { text: 'cat ~/.local/state/session-board/send-key' }),
      el('div', { class: 'send' }, el('input', { id: `key-${id}`, type: 'password', autocomplete: 'off' }), el('button', { type: 'submit', text: '覚える' })));
    const live = el('div', { class: 'live' }, el('div', {}, ask, form, note), el('details', { open: true }, el('summary', { text: '端末の写しとキー' }), screen, keys));
    const node = el('tr', { class: 'reply' }, el('td', { colspan: 5 }, unlock, live));
    const panel = { node, seen: '', drawn: '', busy: false };

    const show = () => { unlock.hidden = key !== ''; live.hidden = key === ''; };
    const say = (message, bad = false) => { note.textContent = message; note.classList.toggle('bad', bad); };

    async function send(what, done) {
      if (panel.busy) return;
      panel.busy = true;
      node.classList.add('busy');
      for (const control of node.querySelectorAll('button')) control.disabled = true;
      try {
        await call('/api/send', { session: id, seen: panel.seen, ...what });
        say(done);
        if (what.text !== undefined) text.value = '';
      } catch (error) {
        failed(error);
      }
      panel.busy = false;
      node.classList.remove('busy');
      for (const control of node.querySelectorAll('button')) control.disabled = false;
      setTimeout(panel.refresh, 250);
    }

    function failed(error) {
      if (error.status === 401) {
        key = '';
        localStorage.removeItem(KEY_STORE);
        show();
      }
      say(error.status ? error.message : 'サーバーにつながりません。送れたかどうかは、端末の写しで確かめてください', true);
    }

    // 選択肢を、端末に出ている文言のままボタンにする。
    function drawAsk(choices, plan) {
      const drawn = JSON.stringify([choices, plan]);
      if (drawn === panel.drawn) return;
      panel.drawn = drawn;
      ask.hidden = !choices;
      if (!choices) return;
      const many = choices.items.some((item) => item.checked !== null);
      ask.replaceChildren(
        ...[plan && el('div', { class: 'plan-text', tabindex: 0, text: plan }),
          choices.cut && el('p', { class: 'note bad', text: '端末の画面に入りきらず、上の部分が見えていません。端末で全体を確かめてから答えてください。' }),
          !plan && choices.context && el('p', { class: 'context', text: choices.context })].filter(Boolean),
        el('p', { class: 'question', text: choices.question }),
        el('div', { class: many ? 'options many' : 'options', role: 'group', 'aria-label': choices.question }, ...choices.items.map((item, i) => {
          const button = el('button', {
            type: 'button', class: item.number ? 'option' : 'option primary',
            ...(item.checked !== null && !item.free && { role: 'checkbox', 'aria-checked': String(item.checked) }),
          },
          el('span', { class: 'mark', 'aria-hidden': 'true', text: item.checked === null ? item.number ?? '' : item.checked ? '✓' : '' }),
          el('span', {}, el('b', { text: item.free ? '自分の言葉で書く' : nameOf(item.label) }), item.free ? el('small', { text: '下の欄に書いて送る' }) : item.description && el('small', { text: item.description })));
          button.addEventListener('click', () => (item.free ? text.focus() : send({ choose: i }, many && item.number ? '切り替えました。決まったら「回答を送る」を押してください' : `「${nameOf(item.label)}」を送りました`)));
          return button;
        })),
      );
    }

    panel.refresh = async () => {
      if (key === '' || panel.busy || document.hidden || !node.isConnected) return;
      try {
        const { screen: seen, choices } = await call(`/api/screen?session=${encodeURIComponent(id)}`);
        if (panel.busy) return;
        panel.seen = seen;
        if (screen.textContent !== seen) {
          // いちばん下を見ていた時は、新しい内容でも下に合わせる。
          const atEnd = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 4;
          screen.textContent = seen;
          if (atEnd) screen.scrollTop = screen.scrollHeight;
        }
        drawAsk(choices, panel.plan);
        if (note.classList.contains('bad') && note.dataset.from === 'read') say('');
        note.dataset.from = '';
      } catch (error) {
        failed(error);
        note.dataset.from = 'read';
      }
    };

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (text.value.trim()) send({ text: text.value }, '送りました');
    });
    text.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.isComposing) form.requestSubmit();
    });
    stop.addEventListener('click', () => send({ key: 'Escape' }, 'Esc を送りました'));
    keys.addEventListener('click', (event) => {
      const name = event.target.closest('[data-key]')?.dataset.key;
      if (name) send({ key: name }, `${name} を送りました`);
    });
    unlock.addEventListener('submit', (event) => {
      event.preventDefault();
      key = unlock.querySelector('input').value.trim();
      if (!key) return;
      localStorage.setItem(KEY_STORE, key);
      for (const other of panels.values()) other.show();
      panel.refresh();
    });
    ask.hidden = true;
    panel.show = show;
    show();
    return panel;
  }

  setInterval(() => { for (const panel of panels.values()) panel.refresh(); }, EVERY);

  return {
    /** 開いている詳細に差し込む行。同じセッションには同じ要素を返す。 */
    rowFor(session) {
      let panel = panels.get(session.sessionId);
      if (!panel) {
        panel = open(session);
        panels.set(session.sessionId, panel);
        setTimeout(panel.refresh);
      }
      panel.plan = session.plan;
      return panel.node;
    },
    close(id) { panels.delete(id); },
  };
}

const NAMES = { Submit: '回答を送る', Next: '次の質問へ', 'Submit answers': '回答を送る', Cancel: 'やめる', Yes: 'はい', No: 'いいえ' };
const nameOf = (label) => (NAMES[label] ? `${NAMES[label]}（${label}）` : label);

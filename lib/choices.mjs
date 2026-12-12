// 端末の画面の写しから、いま出ている選択肢を読み取る。質問、許可の確認、プランの承認が同じ形で出る。
// 2.1.346 の実物（test/screens/）に合わせてある。読めない形なら null を返し、画面側は写しとキーで操作する。
// 枠の上端は、行の左端から続く長い罫線。字下げされたコマンドの中の罫線で、承認する内容の一部を隠されないようにする。
const RULE = /^─{40,}$/;
const INNER_RULE = /^\s*[╌─]{10,}/;
const FOOTER = /\besc to cancel\b/i;
const OPTION = /^(\s*)(❯)?\s*(\d)\. (?:\[([ ✔x])\] )?(\S.*)$/;
const ACTION = /^\s*(❯)?\s+(Submit|Next)$/;
const FREE = /^(Type something|Tell Claude)/;

/**
 * 見ていた画面と今の画面が、答える上で同じか。選択肢の枠があれば、その中だけを比べる。
 * 枠の外では、待っている間も行頭の印が点滅するため、全体を比べると正しい操作まで断ってしまう。
 */
export function sameAsSeen(seen, screen) {
  const part = (text) => {
    const lines = text.split('\n');
    const top = parseChoices(text) ? lines.findLastIndex((line) => RULE.test(line)) : -1;
    return lines.slice(Math.max(top, 0)).map((line) => line.replace(/^[●✻✽✶✳✢∙·*]/, ' ').trimEnd()).join('\n');
  };
  return typeof seen === 'string' && part(seen) === part(screen);
}

/** cut は、枠の上端が画面の外にあって、内容の一部が見えていないこと。
 * { context, cut, question, items: [{ label, description, number, checked, current, free }], typing } | null */
export function parseChoices(screen) {
  const lines = screen.split('\n');
  const footer = lines.findLastIndex((line) => line.trim() !== '');
  if (footer < 0 || !FOOTER.test(lines[footer])) return null;
  // プランの本文にも番号付きの並びがあるので、いちばん下の「1.」から始まる並びを選択肢とみなす。
  const first = lines.slice(0, footer).findLastIndex((line) => OPTION.exec(line)?.[3] === '1');
  if (first < 0) return null;

  const items = [];
  for (const line of lines.slice(first, footer)) {
    const option = OPTION.exec(line);
    const action = ACTION.exec(line);
    if (option && Number(option[3]) === items.length + 1) {
      const [, , cursor, number, mark, label] = option;
      items.push({ label: label.trim(), description: '', number, checked: mark === undefined ? null : mark !== ' ', current: Boolean(cursor), free: FREE.test(label) });
    } else if (action) {
      items.push({ label: action[2], description: '', number: null, checked: null, current: Boolean(action[1]), free: false });
    } else if (line.trim()) {
      const last = items.at(-1);
      last.description = `${last.description} ${line.trim()}`.trim();
    }
  }
  if (!items.some((item) => item.current)) return null;

  const top = lines.slice(0, first).findLastIndex((line) => RULE.test(line));
  const above = lines.slice(top + 1, first).filter((line) => line.trim() && !INNER_RULE.test(line)).map((line) => line.trim());
  return {
    question: above.at(-1) ?? '',
    context: above.slice(0, -1).join('\n'),
    cut: top < 0,
    items,
    typing: /ctrl\+g to edit/.test(lines[footer]) && /enter to (submit|confirm)/.test(lines[footer]), // 自由記入の欄に入っている
  };
}

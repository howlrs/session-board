// tmux の中で動くセッションの画面を写し、人が打つのと同じ形で文字とキーを送る。
import { spawn } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseChoices, sameAsSeen } from './choices.mjs';

// 送れるキー。権限の切り替え（Shift+Tab）や終了（Ctrl+C、Ctrl+D）は入れない。
export const KEYS = new Set(['1', '2', '3', '4', '5', '6', '7', '8', '9', 'Enter', 'Escape', 'Up', 'Down', 'Left', 'Right', 'Tab', 'Space']);
const SUBMIT_AFTER = 500; // 貼り付けが入力欄に入りきってから Enter を送る
const KEY_SETTLE = 150;

export class TerminalError extends Error {}

function tmux(socket, args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn('tmux', ['-S', socket, ...args], { timeout: 5000 });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new TerminalError(`tmux: ${err.trim() || `終了コード ${code}`}`))));
    child.stdin.on('error', () => {}).end(input);
  });
}

/** 貼り付けの外へ抜け出せる制御文字を落とす。改行とタブは残す。 */
export const printable = (text) => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

const statOf = (pid) => {
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const [, , group, , , foreground, ...rest] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  return { group, foreground, startedAt: rest[13] };
};

/** 同じ端末から入力を受け取る子がいるか。Claude Code から開いたエディターなど。 */
function hasChildOn(tty, pid) {
  const children = readdirSync(`/proc/${pid}/task`).flatMap((task) => {
    try {
      return readFileSync(`/proc/${pid}/task/${task}/children`, 'utf8').split(' ').filter(Boolean);
    } catch {
      return []; // 見ている間に終わったスレッド
    }
  });
  return children.some((child) => {
    try {
      return readlinkSync(`/proc/${child}/fd/0`) === tty && statOf(child).group === statOf(child).foreground;
    } catch {
      return false;
    }
  });
}

export class Terminal {
  constructor() {
    this.panes = new Map(); // pid と起動時刻 → { socket, pane } | null
    this.sending = new Set();
  }

  /** そのセッションが入っている tmux の枠。tmux の外なら null。 */
  paneOf({ pid, procStart }) {
    const key = `${pid}/${procStart}`;
    if (!this.panes.has(key)) {
      let pane = null;
      try {
        // 環境変数には秘密も入っているので、要る 2 つだけを取り出して残りは捨てる。
        const value = (name) => readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').find((entry) => entry.startsWith(`${name}=`))?.slice(name.length + 1);
        const socket = value('TMUX')?.split(',')[0];
        const id = value('TMUX_PANE');
        if (socket && /^%\d+$/.test(id ?? '')) pane = { socket, id };
      } catch (error) {
        if (!['ENOENT', 'EACCES', 'ESRCH'].includes(error.code)) throw error;
      }
      this.panes.set(key, pane);
    }
    return this.panes.get(key);
  }

  /** 宛先の枠で、このセッション自身が前面にいることを確かめる。終了後の bash へ送らないため。 */
  async target(entry) {
    const pane = this.paneOf(entry);
    if (!pane) throw new TerminalError('このセッションは tmux の外で動いているので、画面から操作できません');
    const [tty, mode] = (await tmux(pane.socket, ['display-message', '-p', '-t', pane.id, '#{pane_tty}\t#{pane_in_mode}'])).trim().split('\t');
    let own;
    let front;
    try {
      own = readlinkSync(`/proc/${entry.pid}/fd/0`);
      const { group, foreground, startedAt } = statOf(entry.pid);
      front = group === foreground && startedAt === String(entry.procStart) && !hasChildOn(own, entry.pid);
    } catch {
      throw new TerminalError('セッションはもう終わっています');
    }
    if (own !== tty || !front) throw new TerminalError('端末の前面にいるのが、このセッションではありません。送るのをやめました');
    return { ...pane, scrolled: mode !== '0' };
  }

  async screen(entry) {
    const { socket, id } = await this.target(entry);
    return (await tmux(socket, ['capture-pane', '-p', '-t', id])).split('\n').map((line) => line.trimEnd()).join('\n').trimEnd();
  }

  /**
   * 文章（text）、選択肢（choose、上から 0 始まり）、キー（key）のどれか 1 つを送る。
   * seen は人が見ていた写し。選択肢が出ている間は、今の画面と同じ時だけ送る。
   */
  async send(entry, { text, choose, key, seen }) {
    const { socket, id, scrolled } = await this.target(entry);
    if (this.sending.has(entry.pid)) throw new TerminalError('前の送信が終わっていません');
    this.sending.add(entry.pid);
    const press = (...keys) => tmux(socket, ['send-keys', '-t', id, ...keys]);
    try {
      if (scrolled) await press('-X', 'cancel');
      const screen = await this.screen(entry);
      const choices = parseChoices(screen);
      if ((choices || choose !== undefined || (key && key !== 'Escape')) && !sameAsSeen(seen, screen)) {
        throw new TerminalError('端末の画面が変わったので、送るのをやめました。いまの内容を見直してください');
      }
      if (key) return await press(key);
      if (choose !== undefined) return await this.choose(entry, press, choices, choose);
      const field = choices ? await this.openFreeText(entry, press, choices) : null;
      const buffer = `session-board-${entry.pid}`;
      await tmux(socket, ['load-buffer', '-b', buffer, '-'], printable(text));
      await this.target(entry);
      await tmux(socket, ['paste-buffer', '-p', '-r', '-d', '-b', buffer, '-t', id]);
      await sleep(SUBMIT_AFTER);
      // 貼り付けている間に別の確認が出ていたら、Enter がその承認になってしまう。
      const now = parseChoices(await this.screen(entry));
      if (field === null ? now : !now?.items[field]?.current) {
        throw new TerminalError('書いた内容は入力しましたが、途中で端末の表示が変わったので、決定は送っていません。端末の写しを見直してください');
      }
      return await press('Enter');
    } finally {
      this.sending.delete(entry.pid);
    }
  }

  async choose(entry, press, choices, index) {
    const item = choices?.items[index];
    if (!item) throw new TerminalError('その選択肢は、いまの画面にありません');
    if (item.number && !choices.typing) return press(item.number);
    // 番号のない「Submit」や、自由記入の欄にいる間は、矢印で動いて、着いたことを確かめてから決める。
    const steps = index - choices.items.findIndex(({ current }) => current);
    await this.move(press, steps);
    const now = parseChoices(await this.screen(entry))?.items[index];
    if (!now?.current || now.label !== item.label) throw new TerminalError('選択肢へ移動できませんでした。いまの内容を見直してください');
    return press('Enter');
  }

  async move(press, steps) {
    for (let i = 0; i < Math.abs(steps); i += 1) {
      await press(steps > 0 ? 'Down' : 'Up');
      await sleep(KEY_SETTLE);
    }
  }

  /** 選択肢が出ている間の文章は、自由記入の欄に入れる。欄がなければ送らない（別の選択肢を決めてしまうため）。 */
  async openFreeText(entry, press, choices) {
    if (choices.typing) throw new TerminalError('自由記入の欄に、書きかけの内容があります。「いまの内容で決める」か、端末で直してください');
    const index = choices.items.findIndex(({ free }) => free);
    if (index < 0) throw new TerminalError('この確認には文章で答えられません。選択肢から選んでください');
    // 番号で選ぶと、複数選択ではチェックの切り替えになる。どちらの形でも同じになるよう、矢印で欄まで動く。
    await this.move(press, index - choices.items.findIndex(({ current }) => current));
    if (!parseChoices(await this.screen(entry))?.items[index]?.current) throw new TerminalError('自由記入の欄へ移動できませんでした。いまの内容を見直してください');
    return index;
  }
}

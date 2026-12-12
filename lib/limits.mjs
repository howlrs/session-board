// プランの残り枠。Claude Code と agy の公式コマンドに尋ねる。どちらもモデルは呼ばず、トークンは使わない。
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const EVERY = 5 * 60_000;
// 残り枠は { pool: 何に効く枠か, window: 'short'（5 時間）か 'long'（週）, used（%）, resetsAt, at }。
export const ALL = '全体';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** リセット時刻を過ぎた値は古いので、そう分かる形にする。 */
export const settle = (limit, now) => (limit.resetsAt && limit.resetsAt <= now ? { ...limit, used: 0, reset: true } : limit);

/** "Dec 15, 10am" や "3:20pm" を、now より後のいちばん近い時刻にする。読めなければ null。 */
function resetTime(text, now) {
  const found = /^(?:([A-Z][a-z]{2}) (\d{1,2}), )?(\d{1,2})(?::(\d{2}))?(am|pm)\b/.exec(text);
  if (!found) return null;
  const [, month, day, hour, minute = '0', half] = found;
  const date = new Date(now);
  date.setHours((Number(hour) % 12) + (half === 'pm' ? 12 : 0), Number(minute), 0, 0);
  if (month) {
    date.setMonth(MONTHS.indexOf(month), Number(day));
    if (date < now) date.setFullYear(date.getFullYear() + 1);
  } else if (date < now) date.setDate(date.getDate() + 1);
  return date.getTime();
}

/** `claude -p "/usage"` の「Current …: 71% used · … · resets Dec 15, 10am」の行を読む。 */
export function parseClaudeUsage(output, at) {
  const limits = [...output.matchAll(/^Current (session|week)(?: \(([^)]+)\))?: (\d+(?:\.\d+)?)% used(.*)$/gm)].map(([, window, scope, used, rest]) => ({
    pool: !scope || scope === 'all models' ? ALL : scope.replace(/ only$/, ''),
    window: window === 'session' ? 'short' : 'long',
    used: Number(used),
    resetsAt: resetTime(/resets (.+)$/.exec(rest)?.[1] ?? '', at),
    at,
  }));
  if (limits.length === 0) throw new Error('残り枠の行が見つかりません');
  return limits;
}

export function parseAgyUsage(output, at) {
  return JSON.parse(output).command.data.groups.flatMap((group) => group.buckets.map((bucket) => ({
    pool: group.name.replace(/ models$/i, '').replace(' and ', '/'),
    window: bucket.window === 'weekly' ? 'long' : 'short',
    used: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
    resetsAt: bucket.reset_time ? Date.parse(bucket.reset_time) : null,
    at,
  })));
}

const run = async (command, args, options) => {
  const asked = promisify(execFile)(command, args, { timeout: 60_000, ...options });
  asked.child.stdin.end(); // 入力を待たせない
  return (await asked).stdout;
};

async function askClaude() {
  // 会話を残さず、MCP も設定も読まずに起動する。--model は使われないが、万一のため最も軽いものにしておく。
  const args = ['-p', '/usage', '--model', 'haiku', '--no-session-persistence', '--strict-mcp-config', '--setting-sources', ''];
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^CLAUDE_?CODE|^TMUX/.test(name)));
  return run('claude', args, { env, cwd: fileURLToPath(new URL('..', import.meta.url)) });
}

async function askAgy() {
  // 送る前の確認（通信経路とログイン）を行うコマンドを置いている環境では、先に通す。通らなければ何も送らない。
  const precheck = join(homedir(), '.agents/bin/agy-run');
  if (existsSync(precheck)) await run(precheck, ['--check']);
  return run('agy', ['usage', '--json']);
}

/** 読まれている間だけ、5 分に 1 回尋ねる。 */
export class Limits {
  constructor(name, ask, parse) {
    Object.assign(this, { name, ask, parse, limits: [], error: null, askedAt: -Infinity, pending: null });
  }

  read(now) {
    if (!this.pending && now - this.askedAt >= EVERY) {
      this.askedAt = now;
      this.pending = this.ask().then((output) => {
        this.limits = this.parse(output, Date.now());
        this.error = null;
      }).catch((error) => {
        console.error(`${this.name} の残り枠を読めませんでした:`, error.message);
        this.error = '残り枠を読めませんでした';
      }).finally(() => { this.pending = null; });
    }
    return { limits: this.limits.map((limit) => settle(limit, now)), error: this.error };
  }
}

export const claudeLimits = () => new Limits('Claude', askClaude, parseClaudeUsage);
export const agyLimits = () => new Limits('agy', askAgy, parseAgyUsage);

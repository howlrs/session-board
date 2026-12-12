// プランの残り枠。Claude は状態行のスクリプトが書き残した値、agy は公式コマンドの答えを使う。
import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const CLAUDE_FILE = 'claude-limits.json';
const CLAUDE_WINDOW = { five_hour: '5時間枠', seven_day: '週の枠' };
const AGY_WINDOW = { '5h': '5時間枠', weekly: '週の枠' };
const AGY_EVERY = 5 * 60_000;

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
};

/**
 * 状態行に渡された rate_limits を、アカウントごとに残す。
 * 待機中のセッションは古い値を持ったまま描き直すことがある。同じ枠（resets_at が同じ）なら使用率は
 * 増える一方なので、大きい方を残す。
 */
export function saveClaudeLimits(dir, account, rateLimits, now = Date.now()) {
  const all = readJson(join(dir, CLAUDE_FILE)) ?? {};
  const kept = { ...all[account] };
  let changed = false;
  for (const key of Object.keys(CLAUDE_WINDOW)) {
    const { used_percentage: used, resets_at: resets } = rateLimits?.[key] ?? {};
    if (!Number.isFinite(used) || !Number.isFinite(resets)) continue;
    const old = kept[key];
    if (old && (old.resetsAt > resets * 1000 || (old.resetsAt === resets * 1000 && old.used > used))) continue;
    kept[key] = { used, resetsAt: resets * 1000, at: now };
    changed = true;
  }
  if (!changed) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = join(dir, `${CLAUDE_FILE}.${process.pid}.tmp`);
  writeFileSync(temporary, JSON.stringify({ ...all, [account]: kept }), { mode: 0o600 });
  renameSync(temporary, join(dir, CLAUDE_FILE));
}

/** [{ name, used（%）, resetsAt, at }]。窓の始まりが過ぎたものは、使用 0 に戻ったとみなす。 */
export const claudeLimits = (dir, account, now) => {
  const kept = readJson(join(dir, CLAUDE_FILE))?.[account] ?? {};
  return Object.entries(CLAUDE_WINDOW).filter(([key]) => kept[key]).map(([key, name]) => settle({ name, ...kept[key] }, now));
};

/** リセット時刻を過ぎた値は古いので、そう分かる形にする。 */
export const settle = (limit, now) => (limit.resetsAt && limit.resetsAt <= now ? { ...limit, used: 0, reset: true } : limit);

export function parseAgyUsage(output, at) {
  return JSON.parse(output).command.data.groups.flatMap((group) => group.buckets.map((bucket) => ({
    name: `${group.name.replace(/ models$/i, '').replace(' and ', '/')} ${AGY_WINDOW[bucket.window] ?? bucket.name}`,
    used: Math.round((1 - bucket.remaining_fraction) * 1000) / 10,
    resetsAt: bucket.reset_time ? Date.parse(bucket.reset_time) : null,
    at,
  })));
}

const run = promisify(execFile);
async function askAgy() {
  // agy-run --check は、VPN の経路とログインを確かめる共有の入口。通らなければ何も送らない。
  await run(join(homedir(), '.agents/bin/agy-run'), ['--check'], { timeout: 60_000 });
  const { stdout } = await run('agy', ['usage', '--json'], { timeout: 60_000 });
  return stdout;
}

/** agy の残り枠。読まれている間だけ、5 分に 1 回 Google に問い合わせる。 */
export class AgyLimits {
  constructor(ask = askAgy) {
    Object.assign(this, { ask, limits: [], error: null, askedAt: -Infinity, pending: null });
  }

  read(now) {
    if (!this.pending && now - this.askedAt >= AGY_EVERY) {
      this.askedAt = now;
      this.pending = this.ask().then((output) => {
        this.limits = parseAgyUsage(output, Date.now());
        this.error = null;
      }).catch((error) => {
        console.error('agy の残り枠を読めませんでした:', error.message);
        this.error = '残り枠を読めませんでした';
      }).finally(() => { this.pending = null; });
    }
    return { limits: this.limits.map((limit) => settle(limit, now)), error: this.error };
  }
}

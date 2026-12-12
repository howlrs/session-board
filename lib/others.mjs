// Codex と agy（Antigravity CLI）の今日の使用量。どちらも手元の会話ログから足し上げる。
import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALL, agyLimits, settle } from './limits.mjs';
import { Tail } from './tail.mjs';
import { add, dayOf, empty } from './usage.mjs';

const SCAN_EVERY = 10_000;
const LIMITS_WITHIN = 7 * 24 * 60 * 60 * 1000; // 残り枠は、今日使っていなくても直近の記録から読む
const DAY_MINUTES = 24 * 60;

/** 日とモデルごとの使用量を足す、ログ 1 つ分の読み手。 */
class DayLog {
  constructor(path, words) {
    this.tail = new Tail(path);
    this.words = words.map((word) => Buffer.from(word));
    this.reset();
  }

  reset() {
    this.parts = new Map();
  }

  sync() {
    const data = this.tail.read(() => this.reset());
    for (let from = 0; data && from < data.length;) {
      const found = data.indexOf(0x0a, from);
      const end = found < 0 ? data.length : found;
      const line = data.subarray(from, end);
      from = end + 1;
      if (!this.words.some((word) => line.includes(word))) continue;
      try {
        this.take(JSON.parse(line.toString('utf8')));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }

  count(at, model, used) {
    const key = `${dayOf(at)},${model}`;
    const part = this.parts.get(key) ?? { day: dayOf(at), model, used: empty() };
    add(part.used, used);
    this.parts.set(key, part);
  }
}

export class CodexLog extends DayLog {
  constructor(path) {
    super(path, ['"token_count"', '"turn_context"']);
  }

  reset() {
    super.reset();
    Object.assign(this, { model: '', counted: null, limits: null, plan: null });
  }

  take({ type, timestamp, payload }) {
    if (type === 'turn_context') this.model = payload.model;
    if (payload?.type !== 'token_count') return;
    const at = Date.parse(timestamp);
    const { info, rate_limits: rate } = payload;
    if (rate?.primary) {
      this.plan = rate.plan_type;
      this.limits = [rate.primary, rate.secondary].filter(Boolean).map((window) => ({
        pool: ALL, window: window.window_minutes <= DAY_MINUTES ? 'short' : 'long', used: window.used_percent, resetsAt: window.resets_at * 1000, at,
      }));
    }
    const total = info && JSON.stringify(info.total_token_usage);
    if (!info || total === this.counted) return; // 残り枠だけの更新で、同じ使用量が繰り返される
    this.counted = total;
    // Codex の input_tokens はキャッシュ読みを含む。
    const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = info.last_token_usage;
    this.count(at, this.model, { output, input: input - cached, cacheRead: cached });
  }
}

export class AgyLog extends DayLog {
  constructor(path) {
    super(path, ['"output_tokens"']);
  }

  reset() {
    super.reset();
    this.counted = new Set();
  }

  take({ step_index: step, created_at: at, model, input_tokens: input = 0, cache_read_tokens: cacheRead = 0, output_tokens: output }) {
    if (output === undefined || this.counted.has(step)) return;
    this.counted.add(step);
    this.count(Date.parse(at), model, { output, input, cacheRead });
  }
}

const listed = (dir) => (existsSync(dir) ? readdirSync(dir) : []);

export class Others {
  constructor({ home = homedir(), limits = agyLimits() } = {}) {
    Object.assign(this, { home, limits, logs: new Map(), scannedAt: -Infinity, result: [] });
  }

  read(now) {
    if (now - this.scannedAt >= SCAN_EVERY || now < this.scannedAt) {
      this.result = [this.codex(now), this.agy(now)].filter(Boolean);
      this.scannedAt = now;
    }
    return this.result;
  }

  /** since より後に書かれたログを、新しい順に読んで返す。 */
  recent(paths, since, Log) {
    return paths
      .map((path) => ({ path, at: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 }))
      .filter(({ at }) => at >= since)
      .sort((a, b) => b.at - a.at)
      .map(({ path, at }) => {
        if (!this.logs.has(path)) this.logs.set(path, new Log(path));
        return { at, log: () => { const log = this.logs.get(path); log.sync(); return log; } };
      });
  }

  account(service, now, logs, rest) {
    const account = { id: service, service, live: 0, today: empty(), models: {}, limits: [], ...rest };
    for (const { day, model, used } of logs.flatMap((log) => [...log.parts.values()])) {
      if (day !== dayOf(now)) continue;
      add(account.today, used);
      account.models[model] = add(account.models[model] ?? empty(), used);
    }
    return account;
  }

  codex(now) {
    const root = join(this.home, '.codex/sessions');
    if (!existsSync(root)) return null;
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const paths = readdirSync(root, { recursive: true }).filter((name) => name.endsWith('.jsonl')).map((name) => join(root, name));
    const files = this.recent(paths, now - LIMITS_WITHIN, CodexLog);
    const today = files.filter(({ at }) => at >= midnight).map(({ log }) => log());
    let latest = null;
    for (const log of today) if (log.limits && !(latest?.limits[0].at > log.limits[0].at)) latest = log;
    for (const { log } of latest ? [] : files) {
      if (log().limits) { latest = log(); break; }
    }
    return this.account('Codex', now, today, { name: null, plan: latest?.plan ?? null, pools: [ALL], limits: (latest?.limits ?? []).map((limit) => settle(limit, now)) });
  }

  agy(now) {
    const root = join(this.home, '.gemini/antigravity-cli/brain');
    if (!existsSync(root)) return null;
    const paths = listed(root).map((id) => join(root, id, '.system_generated/logs/transcript.jsonl'));
    const today = this.recent(paths, new Date(now).setHours(0, 0, 0, 0), AgyLog).map(({ log }) => log());
    const { limits, error } = this.limits.read(now);
    return this.account('agy', now, today, { name: null, plan: null, pools: ['Gemini', 'Claude/GPT'], limits, error });
  }
}

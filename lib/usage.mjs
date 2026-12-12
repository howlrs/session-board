// 会話ログに残る応答ごとの使用量を、セッション別とアカウント別にまとめる。
// 認証情報（.credentials.json）は読まない。アカウントの名前だけを .claude.json から引く。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { claudeLimits } from './limits.mjs';
import { Tail } from './tail.mjs';

const SCAN_EVERY = 10_000; // 終わったセッションの分まで探すので、画面の更新より間をあける
const USAGE = Buffer.from('"usage"');
const OWNER = Buffer.from('"session-owner"');

export const empty = () => ({ output: 0, input: 0, cacheRead: 0 });
export const add = (sum, part) => {
  for (const key of Object.keys(sum)) sum[key] += part[key];
  return sum;
};

export const dayOf = (time) => {
  const date = new Date(time);
  return date.getFullYear() * 10000 + (date.getMonth() + 1) * 100 + date.getDate();
};

/** 1 つのログ（本体、または sub-agent）の使用量。日、アカウント、モデルごとに足していく。 */
export class UsageLog {
  constructor(path) {
    this.tail = new Tail(path);
    this.reset();
  }

  reset() {
    this.parts = new Map();
    this.counted = new Set(); // 1 つの応答が、中身の数だけ同じ使用量の行に分かれて残る
    this.owner = null;
    this.context = null; // 直近の応答の時点で、モデルが読んでいた量
  }

  sync() {
    const data = this.tail.read(() => this.reset());
    for (let from = 0; data && from < data.length;) {
      const found = data.indexOf(0x0a, from);
      const end = found < 0 ? data.length : found;
      const line = data.subarray(from, end);
      from = end + 1;
      // ログの大半は使用量のない長い行なので、JSON にする前に落とす。
      if (!line.includes(USAGE) && !line.includes(OWNER)) continue;
      try {
        this.take(JSON.parse(line.toString('utf8')));
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
  }

  take({ type, accountUuid, timestamp, message }) {
    if (type === 'session-owner') this.owner = accountUuid ?? null;
    if (type !== 'assistant' || !message?.usage || message.model === '<synthetic>' || this.counted.has(message.id)) return;
    this.counted.add(message.id);
    const { input_tokens = 0, output_tokens = 0, cache_read_input_tokens = 0, cache_creation_input_tokens = 0 } = message.usage;
    const used = { output: output_tokens, input: input_tokens + cache_creation_input_tokens, cacheRead: cache_read_input_tokens };
    this.context = used.input + used.cacheRead + used.output;
    const key = [dayOf(Date.parse(timestamp)), this.owner, message.model].join();
    const part = this.parts.get(key) ?? { day: dayOf(Date.parse(timestamp)), owner: this.owner, model: message.model, used: empty() };
    add(part.used, used);
    this.parts.set(key, part);
  }
}

export class Usage {
  constructor({ claudeDir, accountFile, stateDir }) {
    Object.assign(this, { projects: join(claudeDir, 'projects'), accountFile, stateDir });
    this.logs = new Map(); // パス → { sessionId, main, log }
    this.scannedAt = -Infinity;
    this.result = null;
  }

  /** { accounts, sessions: Map(sessionId → 使用量) }。liveIds は開いているセッション。 */
  read(now, liveIds) {
    const isNew = [...liveIds].some((id) => !this.result?.liveIds.has(id));
    if (isNew || now - this.scannedAt >= SCAN_EVERY || now < this.scannedAt) {
      this.scan(now, liveIds);
      this.result = { liveIds: new Set(liveIds), ...this.summarize(now, liveIds) };
      this.scannedAt = now;
    }
    return this.result;
  }

  // 開いているセッションは全期間、終わったセッションは今日書かれたものだけを読む。
  scan(now, liveIds) {
    const midnight = new Date(now).setHours(0, 0, 0, 0);
    const wanted = new Set();
    const visit = (path, sessionId, main) => {
      const changedAt = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (changedAt === undefined || (changedAt < midnight && !liveIds.has(sessionId))) return;
      wanted.add(path);
      if (!this.logs.has(path)) this.logs.set(path, { sessionId, main, log: new UsageLog(path) });
      this.logs.get(path).log.sync();
    };
    for (const project of existsSync(this.projects) ? readdirSync(this.projects, { withFileTypes: true }) : []) {
      if (!project.isDirectory()) continue;
      const folder = join(this.projects, project.name);
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.jsonl')) visit(join(folder, entry.name), entry.name.slice(0, -6), true);
        const helpers = join(folder, entry.name, 'subagents');
        if (!entry.isDirectory() || !existsSync(helpers)) continue;
        for (const name of readdirSync(helpers, { recursive: true })) {
          if (name.endsWith('.jsonl')) visit(join(helpers, name), entry.name, false);
        }
      }
    }
    for (const path of this.logs.keys()) if (!wanted.has(path)) this.logs.delete(path);
  }

  summarize(now, liveIds) {
    const today = dayOf(now);
    const logs = [...this.logs.values()];
    const owners = new Map(logs.filter(({ main }) => main).map(({ sessionId, log }) => [sessionId, log.owner]));
    const sessions = new Map([...liveIds].map((id) => [id, { account: owners.get(id) ?? null, context: null, today: empty(), total: empty(), models: {} }]));
    const accounts = new Map();
    const accountOf = (id) => {
      if (!accounts.has(id)) accounts.set(id, { id, live: 0, today: empty(), models: {} });
      return accounts.get(id);
    };
    for (const { account } of sessions.values()) if (account) accountOf(account).live += 1;

    for (const { sessionId, main, log } of logs) {
      const session = sessions.get(sessionId);
      if (session && main) session.context = log.context;
      for (const { day, owner, model, used } of log.parts.values()) {
        if (session) {
          add(session.total, used);
          session.models[model] = (session.models[model] ?? 0) + used.output;
        }
        if (day !== today) continue;
        if (session) add(session.today, used);
        // sub-agent のログには持ち主が書かれないので、呼び出したセッションのものとする。
        const account = accountOf(owner ?? owners.get(sessionId) ?? null);
        add(account.today, used);
        account.models[model] = (account.models[model] ?? 0) + used.output;
      }
    }
    const named = this.names();
    return {
      sessions,
      accounts: [...accounts.values()].map((account) => ({
        ...account, service: 'Claude', ...named(account.id), limits: account.id ? claudeLimits(this.stateDir, account.id, now) : [],
      })).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  // プランが分かるのは、いまログインしているアカウントだけ。
  names() {
    let config = {};
    try {
      config = JSON.parse(readFileSync(this.accountFile, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    const { knownAccounts = {}, oauthAccount } = config;
    return (id) => {
      const current = id !== null && oauthAccount?.accountUuid === id;
      const tier = current && /max_\d+x/.exec(oauthAccount.organizationRateLimitTier ?? '')?.[0].replace('max_', 'Max ');
      return {
        name: (current ? oauthAccount.emailAddress : knownAccounts[id]?.emailAddress) ?? (id ? `名前の分からないアカウント ${id.slice(0, 8)}` : '持ち主の記録なし'),
        plan: current ? [tier?.startsWith(oauthAccount.planDisplayName) ? null : oauthAccount.planDisplayName, tier].filter(Boolean).join('、') || null : null,
      };
    };
  }
}

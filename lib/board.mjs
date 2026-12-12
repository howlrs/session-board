import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { claudeLimits } from './limits.mjs';
import { Others } from './others.mjs';
import { PHASES } from './phase.mjs';
import { readSteps } from './steps.mjs';
import { Terminal } from './terminal.mjs';
import { Transcript } from './transcript.mjs';
import { Usage } from './usage.mjs';

const QUIET_AFTER = 2 * 60 * 60 * 1000; // これより長く待機なら「しばらく動きなし」
const HELPER_STALE = 30 * 60 * 1000; // 終了の印がなく、これより長く書き込みのない sub-agent は数えない
const TRAIL_CELLS = 48;

const readJson = (path) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    // 置き換えの瞬間に消えた・書きかけだったファイルは、次の周期で読み直す。
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
};

/** pid が生きていて、同じプロセスか（pid の使い回しを起動時刻で見分ける）。 */
export function isSameProcess({ pid, procStart }) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const startTime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return procStart !== undefined && startTime === String(procStart);
  } catch {
    return false;
  }
}

/** 依頼の始めから今までの操作を、最大 48 マスに畳む。 */
export function trailOf(ops) {
  const known = ops.filter((op) => op.phase).map((op) => PHASES.indexOf(op.phase));
  if (known.length <= TRAIL_CELLS) return known;
  return Array.from({ length: TRAIL_CELLS }, (_, cell) => {
    const from = Math.floor((cell * known.length) / TRAIL_CELLS);
    const to = Math.floor(((cell + 1) * known.length) / TRAIL_CELLS);
    return mostCommon(known.slice(from, to));
  });
}

// 同数なら後に出た方。
function mostCommon(values) {
  const count = new Map();
  let best = null;
  for (const value of values) count.set(value, (count.get(value) ?? 0) + 1);
  for (const value of values) if (best === null || count.get(value) >= count.get(best)) best = value;
  return best;
}

export class Board {
  constructor({ claudeDir = join(homedir(), '.claude'), stepsDir, isAlive = isSameProcess, home = homedir(), limits = claudeLimits(), others = new Others({ home }), terminal = new Terminal() }) {
    Object.assign(this, { claudeDir, stepsDir, isAlive, home, others, terminal });
    this.transcripts = new Map();
    this.finishedHelpers = new Set();
    this.usage = new Usage({ claudeDir, accountFile: join(home, '.claude.json'), limits });
  }

  live() {
    const dir = join(this.claudeDir, 'sessions');
    return readdirSync(dir)
      .filter((name) => /^\d+\.json$/.test(name))
      .map((name) => readJson(join(dir, name)))
      // claude -p の 1 回きりの実行は数秒で消え、一覧の行がずれるので出さない。
      .filter((entry) => entry?.sessionId && entry.entrypoint !== 'sdk-cli' && this.isAlive(entry));
  }

  /** 操作の宛先。状態ファイルを読み直し、まだ動いているものだけを返す。 */
  find(sessionId) {
    const entry = this.live().find((candidate) => candidate.sessionId === sessionId);
    return entry ? { entry } : null;
  }

  read(now = Date.now()) {
    const live = this.live();
    const ids = new Set(live.map((entry) => entry.sessionId));
    for (const id of this.transcripts.keys()) if (!ids.has(id)) this.transcripts.delete(id);
    const { accounts, sessions: usage } = this.usage.read(now, ids);
    return { at: now, accounts: [...accounts, ...this.others.read(now)], sessions: live.map((entry) => ({ ...this.describe(entry, now), usage: usage.get(entry.sessionId) })) };
  }

  transcript(sessionId) {
    let transcript = this.transcripts.get(sessionId);
    if (!transcript) {
      const projects = join(this.claudeDir, 'projects');
      const folder = existsSync(projects)
        && readdirSync(projects).find((name) => existsSync(join(projects, name, `${sessionId}.jsonl`)));
      if (!folder) return null; // 最初の依頼の前はまだ無い
      transcript = new Transcript(join(projects, folder, `${sessionId}.jsonl`));
      this.transcripts.set(sessionId, transcript);
    }
    transcript.sync();
    return transcript;
  }

  helpers(transcript, now) {
    const dir = join(transcript.path.replace(/\.jsonl$/, ''), 'subagents');
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((name) => name.endsWith('.meta.json')).flatMap((name) => {
      const path = join(dir, name);
      if (this.finishedHelpers.has(path)) return [];
      const meta = readJson(path);
      if (!meta) return [];
      if (meta.finished) {
        this.finishedHelpers.add(path);
        return [];
      }
      const log = path.replace(/\.meta\.json$/, '.jsonl');
      const active = existsSync(log) && now - statSync(log).mtimeMs < HELPER_STALE;
      return active ? [String(meta.description ?? meta.agentType ?? 'sub-agent')] : [];
    });
  }

  describe(entry, now) {
    const transcript = this.transcript(entry.sessionId);
    const request = transcript?.request ?? null;
    const ops = transcript?.ops ?? [];
    const running = [...(transcript?.open.values() ?? [])];
    const question = running.find((op) => op.name === 'AskUserQuestion');
    const helpers = transcript ? this.helpers(transcript, now) : [];
    const changedAt = entry.statusUpdatedAt ?? entry.updatedAt ?? entry.startedAt;
    // 待機中は最後の発言から数える。別セッションへの返信で状態の時刻だけが新しくなることがある。
    const says = transcript?.says ?? [];
    const since = entry.status !== 'busy' && says.length ? Math.min(changedAt, says.at(-1).at) : changedAt;
    const state = stateOf({ status: entry.status, question, helpers, quietFor: now - since });

    let steps = readSteps(this.stepsDir, entry.sessionId);
    // 完了した工程のあとに新しい依頼が来たら、前の依頼のものなので出さない。
    if (steps && steps.current === steps.steps.length && request?.at > steps.updatedAt) steps = null;
    // 要約も、いまの依頼より前のものは出さない。
    const recap = transcript?.recap && (!request || transcript.recap.at >= request.at) ? transcript.recap : null;

    const workspace = join(this.home, 'workspace');
    const root = entry.cwd.startsWith(`${workspace}/`) ? workspace : this.home;
    const recent = ops.filter((op) => op.phase).slice(-6).map((op) => op.phase);
    return {
      pid: entry.pid,
      startedAt: entry.startedAt,
      sessionId: entry.sessionId,
      title: entry.name ?? '（まだ名前なし）',
      place: relative(root, entry.cwd) || '~',
      link: /^session_\w+$/.test(entry.bridgeSessionId ?? '') ? `https://claude.ai/code/${entry.bridgeSessionId}` : null,
      state,
      sendable: this.terminal.paneOf(entry) !== null,
      status: entry.status ?? null,
      since: question?.at ?? since,
      request,
      steps,
      recap,
      says,
      question: question?.label ?? null,
      plan: running.find((op) => op.plan)?.plan ?? null,
      helpers,
      running: running.filter((op) => op !== question).map(({ label, at }) => ({ label, at })),
      recentOps: ops.slice(-8).map(({ label, phase, at, endedAt }) => ({ label, phase, at, endedAt })),
      opCount: ops.length,
      phase: mostCommon(recent),
      phaseCount: Object.fromEntries(PHASES.map((phase) => [phase, ops.filter((op) => op.phase === phase).length])),
      trail: trailOf(ops),
    };
  }
}

// blocked: 返事がないと進まない / yours: 終わって待っている / quiet: 長く待機
// working: 応答中 / background: 応答は終わり、裏の処理が残っている
export function stateOf({ status, question, helpers, quietFor }) {
  if (question || status === 'waiting') return 'blocked';
  if (status === 'busy') return 'working';
  if (status === 'shell' || helpers.length > 0) return 'background';
  return quietFor >= QUIET_AFTER ? 'quiet' : 'yours';
}

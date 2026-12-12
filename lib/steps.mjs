import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const stateDir = () =>
  join(process.env.XDG_STATE_HOME || join(homedir(), '.local/state'), 'session-board');

const fileOf = (dir, sessionId) => {
  if (!/^[\w-]{8,64}$/.test(sessionId ?? '')) throw new Error('セッション ID の形が正しくありません');
  return join(dir, `${sessionId}.json`);
};

/** 申告された工程。{ steps: string[], current: 0 始まり（steps.length で完了）, updatedAt } */
export function readSteps(dir, sessionId) {
  let value;
  try {
    value = JSON.parse(readFileSync(fileOf(dir, sessionId), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return null;
    throw error;
  }
  const { steps, current, updatedAt } = value;
  const valid = Array.isArray(steps) && steps.length > 0 && steps.every((s) => typeof s === 'string')
    && Number.isInteger(current) && current >= 0 && current <= steps.length;
  return valid ? { steps, current, updatedAt } : null;
}

export function writeSteps(dir, sessionId, { steps, current }, now = Date.now()) {
  const file = fileOf(dir, sessionId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ steps, current, updatedAt: now }), { mode: 0o600 });
  renameSync(temporary, file);
}

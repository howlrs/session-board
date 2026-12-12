#!/usr/bin/env node
// Claude Code の状態行（statusLine）から呼ばれる。渡される残り枠を書き残すだけで、何も表示しない。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { saveClaudeLimits } from '../lib/limits.mjs';
import { stateDir } from '../lib/steps.mjs';

try {
  const { rate_limits: rateLimits } = JSON.parse(readFileSync(0, 'utf8'));
  const account = JSON.parse(readFileSync(join(homedir(), '.claude.json'), 'utf8')).oauthAccount?.accountUuid;
  if (rateLimits && account) saveClaudeLimits(stateDir(), account, rateLimits);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

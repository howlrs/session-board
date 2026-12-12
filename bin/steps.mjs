#!/usr/bin/env node
// セッションが自分の工程を申告するコマンド。Claude Code の Bash から呼ぶ。
import { readSteps, stateDir, writeSteps } from '../lib/steps.mjs';

const USAGE = `使い方:
  steps plan "調べる" "作る" "確かめる"   工程を並べる（1 番目が現在）
  steps next                              次の工程へ進む（最後の次は完了）
  steps at 2                              2 番目を現在にする
  steps done                              すべて完了にする
  steps show                              いまの申告を表示する`;

function main([command, ...args]) {
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sessionId) throw new Error('CLAUDE_CODE_SESSION_ID がありません。Claude Code のセッションの中で使ってください');
  const dir = stateDir();
  if (command === 'plan') {
    const steps = args.map((step) => step.trim()).filter(Boolean);
    if (steps.length < 2 || steps.length > 12) throw new Error('工程は 2〜12 個で並べてください');
    writeSteps(dir, sessionId, { steps, current: 0 });
  } else if (['next', 'at', 'done', 'show'].includes(command)) {
    const plan = readSteps(dir, sessionId);
    if (!plan) throw new Error('先に steps plan で工程を並べてください');
    const { steps } = plan;
    let { current } = plan;
    if (command === 'next') current = Math.min(current + 1, steps.length);
    if (command === 'done') current = steps.length;
    if (command === 'at') {
      const target = Number(args[0]);
      if (!Number.isInteger(target) || target < 1 || target > steps.length) throw new Error(`1〜${steps.length} で指定してください`);
      current = target - 1;
    }
    if (command !== 'show') writeSteps(dir, sessionId, { steps, current });
  } else {
    throw new Error(USAGE);
  }
  const { steps, current } = readSteps(dir, sessionId);
  console.log(current === steps.length ? `完了 ${steps.length}/${steps.length}` : `${current + 1}/${steps.length} ${steps[current]}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}

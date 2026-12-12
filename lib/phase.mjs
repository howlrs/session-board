// 1 回の操作を 4 つの段のどれかに分類する。コマンドの説明文と中身からの推定で、
// 申告された工程ではない。画面でも必ず「推定」と添えて出す。
export const PHASES = ['look', 'make', 'check', 'ship'];

const TOOL_PHASE = {
  Read: 'look', Grep: 'look', Glob: 'look', LS: 'look', WebSearch: 'look', WebFetch: 'look',
  ToolSearch: 'look', ListAgents: 'look', ReadNotifications: 'look', LSP: 'look',
  Edit: 'make', Write: 'make', NotebookEdit: 'make',
};

// コマンドの中身から確実に言えるもの。説明文より優先する。
const SHIP_CMD = /\bgit\s+(-C\s+\S+\s+)?(commit|push|merge|tag\s+-?[av\d])|\b(gh|glab)\s+(pr|mr|release|issue)\s+(create|merge|comment|edit|close)|\b(wrangler|vercel|firebase|gcloud\s+run|cdk|terraform)\s+(deploy|apply|publish)|\bnpm\s+publish/;
const CHECK_CMD = /\b(pytest|vitest|jest|playwright\s+test|node\s+--test|tsc|eslint|clippy|ruff|mypy|sloplint|shellcheck)\b|\b(npm|pnpm|yarn|bun|cargo|go|make|uv\s+run)\s+(run\s+)?(test|check|lint|build|typecheck|vet)/;
const MAKE_CMD = /\bsed\s+-i|\bgit\s+apply\b|\btee\s+[^|]|\.write_text\(|(^|[\s;&])cat\s*>+\s*\S/;

// 説明文の先頭の動詞。"Check why …" は調べものが多いので look に置く。
const VERB = {
  ship: /^(commit|push|merge|deploy|publish|release|open (a |the )?(pr|pull|mr|issue)|record|save|post|send)\b/i,
  check: /^(verify|confirm|validate|test|lint|type-?check|build|re-?run|re-?check|render|screenshot|run\b.*\b(tests?|checks?|lint|suite|build|sweep))/i,
  make: /^(add|write|create|update|fix|edit|replace|implement|generate|rename|remove|delete|insert|apply|patch|refactor|move|copy|set|make|convert|append|draft|scaffold|restore|rewrite|correct|clean)\b/i,
  look: /^(read|show|list|find|search|inspect|look|preview|survey|count|compare|check|see|view|get|fetch|print|locate|examine|explore|query|sample|probe|summari[sz]e|extract|measure|review|scan|trace|identify|test whether|dump|collect|recall|load|display|tail|wait|poll|try|download)\b/i,
};

export function phaseOf(name, input = {}) {
  if (TOOL_PHASE[name]) return TOOL_PHASE[name];
  if (name !== 'Bash') return null;
  const command = String(input.command ?? '');
  const description = String(input.description ?? '').trim();
  if (SHIP_CMD.test(command)) return 'ship';
  if (CHECK_CMD.test(command)) return 'check';
  for (const phase of ['ship', 'check', 'make', 'look']) {
    if (VERB[phase].test(description)) return phase;
  }
  return MAKE_CMD.test(command) ? 'make' : null;
}

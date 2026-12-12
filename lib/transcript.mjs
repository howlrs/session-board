import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { basename } from 'node:path';
import { phaseOf } from './phase.mjs';

const SAYS_KEPT = 6;

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

const textOf = (content) =>
  typeof content === 'string'
    ? content
    : (content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');

// 人の依頼文から、画面で読む必要のない包みを外す。
function cleanPrompt(raw) {
  const command = raw.match(/<command-name>([^<]+)<\/command-name>/);
  if (command) {
    const args = raw.match(/<command-args>([\s\S]*?)<\/command-args>/);
    return `${command[1]} ${args?.[1] ?? ''}`.trim();
  }
  return raw
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '')
    .replace(/<\/?pasted_content[^>]*>/g, '')
    .replace(/\[Image[^\]]*\]/g, '')
    .trim();
}

const requestOf = (raw, at) => ({ text: clip(cleanPrompt(raw) || '（画像のみ）', 2000), at });

function labelOf(name, input) {
  const file = input.file_path ?? input.notebook_path;
  if (name === 'AskUserQuestion') return input.questions?.[0]?.question ?? '質問';
  if (name === 'Skill') return `Skill: ${input.skill ?? ''}`;
  if (file) return `${name}: ${basename(String(file))}`;
  return String(input.description ?? input.query ?? input.command ?? input.pattern ?? name);
}

/** 1 セッションの会話ログを、増えた分だけ読み進めて要点を持つ。 */
export class Transcript {
  constructor(path) {
    this.path = path;
    this.reset();
  }

  reset() {
    this.offset = 0;
    this.rest = Buffer.alloc(0);
    this.request = null; // 直近の人の依頼
    this.says = []; // 直近の依頼に対する報告（新しいものが後ろ）
    this.recap = null; // Claude Code が離席時に書く要約
    this.ops = []; // 直近の依頼に対する操作
    this.open = new Map(); // 結果がまだ返っていない操作
    this.inTurn = false;
    this.aside = false; // 待機中に届いた、別セッションからの連絡に答えている間
    this.askers = new Set(); // 向こうから連絡してきたセッション
    this.asking = false; // こちらから他のセッションに頼みごとをしている
  }

  /** 追記分を取り込む。変化があれば true。 */
  sync() {
    const fd = openSync(this.path, 'r');
    try {
      const { size } = fstatSync(fd);
      if (size < this.offset) this.reset();
      if (size === this.offset) return false;
      const chunk = Buffer.alloc(size - this.offset);
      const read = readSync(fd, chunk, 0, chunk.length, this.offset);
      this.offset += read;
      const data = Buffer.concat([this.rest, chunk.subarray(0, read)]);
      const end = data.lastIndexOf(0x0a);
      // 書きかけの最終行は次回に回す。
      this.rest = Buffer.from(data.subarray(end + 1));
      if (end < 0) return false;
      for (const line of data.toString('utf8', 0, end).split('\n')) {
        if (!line) continue;
        try {
          this.take(JSON.parse(line));
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
        }
      }
      return true;
    } finally {
      closeSync(fd);
    }
  }

  take(record) {
    if (record.isSidechain) return;
    const at = Date.parse(record.timestamp);
    if (record.type === 'user') this.takeUser(record, at);
    else if (record.type === 'assistant') this.takeAssistant(record, at);
    else if (record.type === 'attachment' && record.attachment?.type === 'queued_command') this.takeQueued(record.attachment, at);
    else if (record.type === 'system' && record.subtype === 'away_summary') {
      this.recap = { text: String(record.content ?? '').replace(/\s*\(turn off recaps in \/config\)\s*$/, ''), at };
    }
  }

  // 応答中に届いた連絡。人のものなら依頼を差し替えるが、作業は続いているので操作と報告は残す。
  takeQueued({ origin, prompt }, at) {
    if (origin?.kind === 'peer') this.askers.add(origin.from);
    if (origin?.kind === 'human') this.request = requestOf(textOf(prompt), at);
  }

  takeUser(record, at) {
    const content = record.message?.content;
    for (const block of Array.isArray(content) ? content : []) {
      if (block.type !== 'tool_result') continue;
      const op = this.open.get(block.tool_use_id);
      if (op) op.endedAt = at;
      this.open.delete(block.tool_use_id);
    }
    const raw = textOf(content);
    if (raw.startsWith('[Request interrupted by user')) this.open.clear();
    const origin = record.origin?.kind;
    if (origin) {
      if (origin === 'peer') this.askers.add(record.origin.from);
      // こちらが頼んだことへの返事は、本来の作業の続きとして扱う。
      this.aside = origin === 'peer' && !this.asking && (this.aside || !this.inTurn);
      this.inTurn = true;
    }
    if (record.isMeta || origin !== 'human') return;
    this.request = requestOf(raw, at);
    this.asking = false;
    this.says = [];
    this.ops = [];
    this.open.clear();
  }

  takeAssistant(record, at) {
    if (record.message?.stop_reason === 'end_turn') this.inTurn = false;
    if (this.aside) return;
    for (const block of record.message?.content ?? []) {
      // 作業途中の短い報告は text のほか、中身のある thinking（要約文）としても記録される。
      const words = (block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : '')?.trim();
      if (words) this.says = [...this.says.slice(1 - SAYS_KEPT), { text: clip(words, 4000), at }];
      if (block.type === 'tool_use') {
        const input = block.input ?? {};
        if (block.name === 'SendMessage' && !this.askers.has(input.to)) this.asking = true;
        const op = {
          name: block.name,
          label: clip(labelOf(block.name, input).replace(/\s+/g, ' '), 200),
          phase: phaseOf(block.name, input),
          at,
          endedAt: null,
        };
        this.ops.push(op);
        this.open.set(block.id, op);
      }
    }
  }
}

// 读 Claude Code 存在本机的会话记录：~/.claude/projects/<工作目录编码>/<会话id>.jsonl（只读）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cache = new Map();

export function claudeHome() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

// Claude Code 把工作目录里每个非字母数字的字符都换成 -（D:\ai 工作台 → D--ai----）
export function projectDir(cwd) {
  return path.join(claudeHome(), 'projects', path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-'));
}

function records(file) {
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 写到一半 */ }
  }
  return out;
}

function userText(r) {
  if (r.type !== 'user' || r.isMeta || r.isSidechain || r.isCompactSummary) return '';
  const c = r.message?.content;
  if (typeof c === 'string') return c.replace(/^\uFEFF/, '').trim();
  // 数组里有 tool_result 的是工具返回，不是用户说的话
  if (!Array.isArray(c) || c.some((p) => p?.type === 'tool_result')) return '';
  return c.filter((p) => p?.type === 'text').map((p) => p.text).join('').trim();
}

function assistantText(r) {
  if (r.type !== 'assistant' || r.isSidechain) return '';
  const c = r.message?.content;
  return Array.isArray(c) ? c.filter((p) => p?.type === 'text').map((p) => p.text).join('') : '';
}

export function listClaudeSessions(cwd) {
  const dir = projectDir(cwd);
  let names;
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      const st = fs.statSync(file);
      const hit = cache.get(file);
      if (hit && hit.mtimeMs === st.mtimeMs) { out.push(hit.info); continue; }
      let title = '';
      let first = '';
      let count = 0;
      for (const r of records(file)) {
        const named = r.customTitle || r.aiTitle || (r.type === 'summary' ? r.summary : '');
        if (named) title = named;
        const t = userText(r);
        if (t) { count++; if (!first) first = t; }
      }
      if (!count) continue;
      const info = {
        id: name.replace(/\.jsonl$/, ''),
        title: (title || first).replace(/\s+/g, ' ').slice(0, 80),
        cwd: path.resolve(cwd),
        updatedAt: st.mtimeMs,
        messages: count,
      };
      cache.set(file, { mtimeMs: st.mtimeMs, info });
      out.push(info);
    } catch { /* 跳过 */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function readClaudeSession(cwd, id) {
  if (!/^[\w-]{1,100}$/.test(id)) throw new Error('非法会话 id');
  const file = path.join(projectDir(cwd), `${id}.jsonl`);
  if (!fs.existsSync(file)) throw new Error(`找不到 Claude Code 会话 ${id}`);
  const msgs = [];
  for (const r of records(file)) {
    const u = userText(r);
    if (u) { msgs.push({ role: 'user', text: u, ts: Date.parse(r.timestamp) || null }); continue; }
    const a = assistantText(r);
    if (!a.trim()) continue;
    const last = msgs.at(-1);
    if (last?.role === 'assistant') last.text += `\n\n${a}`;
    else msgs.push({ role: 'assistant', text: a, ts: Date.parse(r.timestamp) || null });
  }
  return msgs;
}

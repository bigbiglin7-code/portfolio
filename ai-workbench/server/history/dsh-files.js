// 直接读 DeepSeek Harness 存在硬盘上的会话：$DSH_HOME/sessions/<工作区>/<会话>/session.v4.jsonl.zstd
// dsh 的 ACP 只给 session/list（没有标题）和 session/resume（不回放历史），所以标题和内容从文件里读。
// 只读，不改文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const cache = new Map(); // 文件路径 -> { mtimeMs, size, info }

export function dshHome(custom) {
  return String(custom || '').trim() || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}

function readRecords(file) {
  let raw = fs.readFileSync(file);
  if (file.endsWith('.zstd')) {
    if (typeof zlib.zstdDecompressSync !== 'function') throw new Error('读取 dsh 会话需要 Node.js 22.15 或更新版本');
    raw = zlib.zstdDecompressSync(raw);
  }
  const out = [];
  for (const line of raw.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 写到一半的行 */ }
  }
  return out;
}

function sessionFiles(home) {
  const root = path.join(home, 'sessions');
  const out = [];
  let spaces;
  try { spaces = fs.readdirSync(root, { withFileTypes: true }); } catch { return out; }
  for (const ws of spaces) {
    if (!ws.isDirectory()) continue;
    let dirs;
    try { dirs = fs.readdirSync(path.join(root, ws.name), { withFileTypes: true }); } catch { continue; }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const dir = path.join(root, ws.name, d.name);
      const name = ['session.v4.jsonl.zstd', 'session.v4.jsonl'].find((n) => fs.existsSync(path.join(dir, n)));
      if (name) out.push({ id: d.name, file: path.join(dir, name) });
    }
  }
  return out;
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter((p) => p?.type === 'text' && typeof p.text === 'string')
  .map((p) => p.text)
  .join('');

// 只要用户亲手发的消息（dsh 还会塞系统提醒、时间等，source.kind 不是 user）
const isRealUser = (r) => r.type === 'user/message' && (r.data?.source?.kind ?? 'user') === 'user';

function summarize(id, file) {
  const st = fs.statSync(file);
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.info;
  const recs = readRecords(file);
  const head = recs.find((r) => r.type === 'session') ?? {};
  let title = '';
  let firstUser = '';
  let count = 0;
  for (const r of recs) {
    if (r.type === 'session/title' && r.data?.title) title = r.data.title;
    if (isRealUser(r)) {
      count++;
      if (!firstUser) firstUser = textOf(r.data?.content);
    }
  }
  const info = {
    id: head.id ?? id,
    title: (title || firstUser || '（无标题）').replace(/\s+/g, ' ').slice(0, 80),
    cwd: head.cwd ?? '',
    createdAt: head.createdAt ?? null,
    updatedAt: st.mtimeMs,
    messages: count,
  };
  cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, info });
  return info;
}

export function listDshSessions(home) {
  const out = [];
  for (const { id, file } of sessionFiles(home)) {
    try { out.push(summarize(id, file)); } catch { /* 坏文件跳过 */ }
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

// ACP 新建的会话 id 不带 session- 前缀，目录名带
function findFile(home, id) {
  const want = new Set([id, `session-${id}`, String(id).replace(/^session-/, '')]);
  return sessionFiles(home).find((f) => want.has(f.id))?.file;
}

export function readDshSession(home, id) {
  const file = findFile(home, id);
  if (!file) throw new Error(`找不到 dsh 会话 ${id}`);
  const msgs = [];
  for (const r of readRecords(file)) {
    if (isRealUser(r)) {
      const text = textOf(r.data?.content);
      if (text) msgs.push({ role: 'user', text, ts: r.time });
    } else if (r.type === 'assistant/message') {
      const text = textOf(r.data?.message?.content);
      if (!text.trim()) continue;
      const last = msgs.at(-1);
      // 一轮里有多步（中间夹着工具调用），合成一条回答
      if (last?.role === 'assistant') last.text += `\n\n${text}`;
      else msgs.push({ role: 'assistant', text, ts: r.time });
    }
  }
  return msgs;
}

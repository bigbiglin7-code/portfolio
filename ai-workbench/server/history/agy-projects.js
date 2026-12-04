// Antigravity App 的「项目」：项目定义在 ~/.gemini/config/projects/<id>.json（名字 + 文件夹），
// 每个对话属于哪个项目记在 App 数据目录的 conversation_summaries.db（project_id 一列）。
// 只读，用来在侧栏按项目分组显示 App 的对话。
//
// 注意：通过 ACP（agy acp）新建的对话一律归到 default-cli-project，ACP 没有选项目的办法，
// 想放进某个项目，要先在 App 里建好，再到工作台「接着聊」（接着聊不会改项目）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SPECIAL = {
  'default-cli-project': '命令行 / 工作台建的（CLI Project）',
  'outside-of-project': '不在项目里',
};

export function geminiDir(env = process.env) {
  return env.GEMINI_DIR || path.join(os.homedir(), '.gemini');
}

// agy 参数里的 --app-data-dir（名字的话在 ~/.gemini 下面）；没有就返回 null
export function appDataDirFromArgs(args = [], base = geminiDir()) {
  const i = args.findIndex((a) => a === '--app-data-dir' || a === '--app_data_dir');
  const v = i >= 0 ? args[i + 1] : args.find((a) => /^--app[-_]data[-_]dir=/.test(a))?.split('=').slice(1).join('=');
  if (!v) return null;
  return path.isAbsolute(v) ? v : path.join(base, v);
}

export function readProjects(base = geminiDir()) {
  const names = new Map(Object.entries(SPECIAL));
  let files = [];
  try { files = fs.readdirSync(path.join(base, 'config', 'projects')); } catch { return names; }
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const p = JSON.parse(fs.readFileSync(path.join(base, 'config', 'projects', f), 'utf8'));
      if (p.id && p.name && !SPECIAL[p.id]) names.set(p.id, String(p.name));
    } catch { /* 跳过坏文件 */ }
  }
  return names;
}

// 对话 id -> { projectId, sub }（sub = App 里的子 agent 对话，侧栏不单独列）
export async function readConversationProjects(appDataDir) {
  const out = new Map();
  const file = path.join(appDataDir, 'conversation_summaries.db');
  if (!fs.existsSync(file)) return out;
  let db;
  try {
    const { DatabaseSync } = await import('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    const cols = new Set(db.prepare('pragma table_info(conversation_summaries)').all().map((c) => c.name));
    if (!cols.has('project_id')) return out;
    const parent = cols.has('parent_conversation_id') ? 'parent_conversation_id' : "''";
    for (const r of db.prepare(`select conversation_id id, project_id p, ${parent} parent from conversation_summaries`).all()) {
      out.set(r.id, { projectId: r.p || '', sub: !!r.parent });
    }
  } catch { /* 读不了就不分组 */ } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return out;
}

// 给会话列表加上 project（名字）；子 agent 对话去掉
export async function withProjects(sessions, args, base = geminiDir()) {
  const dir = appDataDirFromArgs(args, base);
  if (!dir) return sessions;
  const [names, convs] = [readProjects(base), await readConversationProjects(dir)];
  if (!convs.size) return sessions;
  return sessions
    .filter((s) => !convs.get(s.id)?.sub)
    .map((s) => {
      const pid = convs.get(s.id)?.projectId;
      return pid === undefined ? s : { ...s, project: names.get(pid) ?? (pid ? `项目 ${pid.slice(0, 8)}` : '不在项目里') };
    });
}

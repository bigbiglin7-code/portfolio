// ACP 接入：任何支持 Agent Client Protocol 的 agent 程序（dsh、Antigravity CLI……）
//
// 每个工作台对话对应 agent 的一个原生会话：第一次 session/new，之后 session/resume 接着聊，
// 所以对话留在 agent 自己的历史里（dsh 桌面版、agy 命令行都能看到、能接着聊）。
import os from 'node:os';
import { withAcp } from '../acp-client.js';
import { flatten } from './cli.js';
import { TIMEOUT_FIELD } from './common.js';
import { dshHome, listDshSessions, readDshSession } from '../history/dsh-files.js';
import { withProjects } from '../history/agy-projects.js';

// 只读：读文件、搜索、上网、思考都放行；改文件、跑命令一律拒绝（写操作以后走工作台审批卡片）
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);

export default {
  type: 'acp',
  label: 'ACP（Agent Client Protocol）',
  description: '通过标准 ACP 协议驱动本机 agent 程序（dsh、Antigravity CLI 等）。对话存在 agent 自己的历史里，桌面版和命令行都能看到、接着聊。',
  native: true,
  fields: [
    { key: 'command', label: '命令', type: 'text', required: true, placeholder: 'agy' },
    { key: 'args', label: '参数（每行一个）', type: 'lines', help: 'dsh：--profile 和 acp 两行；Antigravity：acp 一行' },
    { key: 'cwd', label: '工作目录（新会话建在这里）', type: 'text', placeholder: 'D:\\AI工作区', help: '留空用你的用户目录' },
    {
      key: 'configOptions', label: '会话选项（每行 id=值）', type: 'lines',
      help: '每次开始前设置。dsh 用桌面版登录的账号：model=["deepseek-account","deepseek-flash"]',
    },
    {
      key: 'permissions', label: '它要做的操作', type: 'select', default: 'readonly',
      options: [
        { value: 'readonly', label: '只读：读文件、搜索可以，改文件、跑命令拒绝' },
        { value: 'all', label: '全部同意' },
        { value: 'none', label: '全部拒绝' },
      ],
    },
    {
      key: 'historyFiles', label: '历史内容从哪读', type: 'select', default: 'acp',
      options: [
        { value: 'acp', label: '协议里的 session/load（Antigravity）' },
        { value: 'dsh', label: 'dsh 的会话文件（dsh 不支持 session/load）' },
      ],
    },
    { key: 'dshHome', label: 'DSH_HOME（可空）', type: 'text', placeholder: '默认 ~/.dsh', help: '只在「历史内容从哪读」选 dsh 时用' },
    { ...TIMEOUT_FIELD, default: 900 },
  ],

  async chat({ config, system, messages, signal, session }) {
    const cwd = workDir(config);
    let text = '';
    let collecting = false;
    let sessionId = session?.sessionId;

    // 讨论里的一次性会话不进 App 的数据（去掉 --app-data-dir），免得 App 里多出一堆对话
    return withAcp(clientOpts(session?.oneOff ? { ...config, args: withoutAppDataDir(config.args) } : config, {
      onUpdate: (p) => {
        if (!collecting || p.sessionId !== sessionId) return;
        const u = p.update ?? {};
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? '';
      },
    }), signal, async (c) => {
      let fresh = !sessionId;
      if (sessionId) {
        try {
          await openExisting(c, sessionId, session.cwd || cwd, signal);
        } catch (e) {
          // 会话被删了：新开一个，把历史压成一段带过去
          if (!/not found|unknown|不存在|no such/i.test(String(e.message))) throw e;
          sessionId = null;
          fresh = true;
        }
      }
      if (!sessionId) {
        const r = await c.request('session/new', { cwd, mcpServers: [] }, { signal, timeoutMs: 120000 });
        sessionId = r.sessionId;
      }
      await applyOptions(c, sessionId, config, signal);

      const prompt = fresh ? flatten(system, messages) : String(messages.at(-1)?.content ?? '');
      collecting = true;
      const onAbort = () => c.notify('session/cancel', { sessionId });
      signal?.addEventListener('abort', onAbort, { once: true });
      let r;
      try {
        r = await c.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] }, { signal });
      } finally {
        signal?.removeEventListener('abort', onAbort);
        collecting = false;
      }
      if (r.stopReason === 'refusal') throw new Error('agent 拒绝回答');
      if (r.stopReason === 'cancelled') throw new Error('已取消');
      if (c.can('close')) await c.request('session/close', { sessionId }, { timeoutMs: 10000 }).catch(() => {});
      const u = r.usage ?? r._meta?.usage;
      return {
        text: text.trim(),
        sessionId,
        usage: u ? { input: u.inputTokens ?? u.input_tokens, output: u.outputTokens ?? u.output_tokens } : undefined,
      };
    });
  },

  // 原生会话列表（侧栏「各 agent 的历史」）
  async listSessions({ config, signal }) {
    const fromFiles = config.historyFiles === 'dsh' ? listDshSessions(dshHome(config.dshHome)) : null;
    const listed = await withAcp(clientOpts(config), signal, async (c) => {
      if (!c.can('list')) return null;
      const all = [];
      let cursor;
      do {
        const r = await c.request('session/list', cursor ? { cursor } : {}, { signal, timeoutMs: 60000 });
        all.push(...(r.sessions ?? []));
        cursor = r.nextCursor;
      } while (cursor && all.length < 1000);
      return all;
    });
    if (!listed) return fromFiles ?? [];
    const byId = new Map((fromFiles ?? []).map((s) => [s.id, s]));
    const sessions = listed.map((s) => {
      const f = byId.get(s.sessionId) ?? byId.get(`session-${s.sessionId}`);
      return {
        id: s.sessionId,
        title: s.title || f?.title || '（无标题）',
        cwd: normalizeCwd(s.cwd ?? f?.cwd ?? ''),
        updatedAt: Date.parse(s.updatedAt) || f?.updatedAt || null,
      };
    }).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    // Antigravity App 的数据：标上每个对话属于哪个项目
    return withProjects(sessions, config.args ?? []);
  },

  // 原生会话内容（只读预览）
  async readSession({ config, sessionId, cwd, signal }) {
    if (config.historyFiles === 'dsh') return readDshSession(dshHome(config.dshHome), sessionId);
    const msgs = [];
    await withAcp(clientOpts(config, {
      onUpdate: (p) => {
        if (p.sessionId !== sessionId) return;
        const u = p.update ?? {};
        const role = u.sessionUpdate === 'user_message_chunk' ? 'user' : u.sessionUpdate === 'agent_message_chunk' ? 'assistant' : null;
        if (!role || u.content?.type !== 'text') return;
        const last = msgs.at(-1);
        if (last?.role === role) last.text += u.content.text ?? '';
        else msgs.push({ role, text: u.content.text ?? '' });
      },
    }), signal, async (c) => {
      if (!c.can('load')) throw new Error('这个 agent 不支持读取历史内容（没有 session/load）');
      await c.request('session/load', { sessionId, cwd: cwd || workDir(config), mcpServers: [] }, { signal, timeoutMs: 120000 });
      if (c.can('close')) await c.request('session/close', { sessionId }, { timeoutMs: 10000 }).catch(() => {});
    });
    return msgs.filter((m) => m.text.trim());
  },
};

function workDir(config) {
  return String(config.cwd || '').trim() || os.homedir();
}

// Antigravity 返回的路径有时是 URL 形式：/d%3A/%E4%B8%AA%E4%BA%BA → d:\个人
export function normalizeCwd(cwd) {
  let s = String(cwd ?? '');
  try { s = decodeURIComponent(s); } catch { /* 原样 */ }
  if (process.platform === 'win32' && /^\/[A-Za-z]:\//.test(s)) s = s.slice(1).replaceAll('/', '\\');
  return s;
}

// 去掉 --app-data-dir <目录> / --app-data-dir=<目录>（Antigravity 的一次性会话改存到命令行自己的数据里）
export function withoutAppDataDir(args = []) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (/^--app[-_]data[-_]dir=/.test(args[i])) continue;
    if (/^--app[-_]data[-_]dir$/.test(args[i])) { i++; continue; }
    out.push(args[i]);
  }
  return out;
}

function clientOpts(config, extra = {}) {
  return {
    command: config.command,
    args: config.args ?? [],
    cwd: workDir(config),
    onPermission: (p) => pickPermission(config.permissions, p),
    ...extra,
  };
}

async function openExisting(c, sessionId, cwd, signal) {
  const params = { sessionId, cwd, mcpServers: [] };
  if (c.can('resume')) return c.request('session/resume', params, { signal, timeoutMs: 120000 });
  if (c.can('load')) return c.request('session/load', params, { signal, timeoutMs: 120000 });
  throw new Error('这个 agent 不支持接着旧会话聊（没有 session/resume 或 session/load）');
}

async function applyOptions(c, sessionId, config, signal) {
  for (const line of config.configOptions ?? []) {
    const i = line.indexOf('=');
    if (i <= 0) continue;
    const configId = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    try {
      await c.request('session/set_config_option', { sessionId, configId, value }, { signal, timeoutMs: 30000 });
    } catch (e) {
      throw new Error(`设置会话选项 ${configId} 失败：${e.message}`);
    }
  }
}

// 按设置回答 agent 的权限询问，返回选中的 optionId（null = 取消）
export function pickPermission(policy, params) {
  const opts = params.options ?? [];
  const allow = opts.find((o) => o.kind === 'allow_once') ?? opts.find((o) => o.kind === 'allow_always');
  const reject = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => o.kind === 'reject_always');
  const kind = params.toolCall?.kind ?? 'other';
  const ok = policy === 'all' || (policy !== 'none' && READ_KINDS.has(kind));
  return (ok ? allow : reject)?.optionId ?? null;
}

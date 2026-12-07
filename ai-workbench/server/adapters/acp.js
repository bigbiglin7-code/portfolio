// ACP 接入：任何支持 Agent Client Protocol 的 agent 程序（dsh、Antigravity CLI……）
//
// 每个工作台对话对应 agent 的一个原生会话：第一次 session/new，之后 session/resume 接着聊，
// 所以对话留在 agent 自己的历史里（dsh 桌面版、agy 命令行都能看到、能接着聊）。
import os from 'node:os';
import { withAcp } from '../acp-client.js';
import { flatten } from './cli.js';
import { textOf } from '../attachments.js';
import { TIMEOUT_FIELD } from './common.js';
import { dshHome, listDshSessions, readDshSession } from '../history/dsh-files.js';
import { withProjects } from '../history/agy-projects.js';

// 只读：读文件、搜索、上网、思考都放行；改文件、跑命令一律拒绝（写操作以后走工作台审批卡片）
const READ_KINDS = new Set(['read', 'search', 'fetch', 'think']);
// 「只读 + MCP」档也一律拒绝的：改、删、挪文件，跑命令
const DANGER_KINDS = new Set(['edit', 'delete', 'move', 'execute']);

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
      key: 'model', label: '模型', type: 'choice', fetch: true, options: [{ value: '', label: '默认（按它自己的设置）' }],
      help: '点「读取可选项」从软件里读出它能用的模型和推理强度（只读打开一个已有会话，不发消息）',
    },
    { key: 'effort', label: '推理强度', type: 'choice', fetch: true, options: [{ value: '', label: '默认（按它自己的设置）' }] },
    { key: 'choices', type: 'choices' },
    {
      key: 'configOptions', label: '其他会话选项（每行 id=值，可空）', type: 'lines',
      help: '每次开始前设置，在模型和推理强度之前',
    },
    {
      key: 'permissions', label: '它要做的操作', type: 'select', default: 'readonly',
      options: [
        { value: 'readonly', label: '只读：读文件、搜索可以，改文件、跑命令拒绝' },
        { value: 'mcp', label: '只读 + MCP 等其他工具：改文件、删文件、跑命令仍然拒绝' },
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
    const denied = []; // 按设置拒绝了的操作，附在回复后面，让人知道它想做什么没做成

    // 讨论里的一次性会话不进 App 的数据（去掉 --app-data-dir），免得 App 里多出一堆对话
    return withAcp(clientOpts(session?.oneOff ? { ...config, args: withoutAppDataDir(config.args) } : config, {
      onPermission: (p) => {
        const id = pickPermission(config.permissions, p);
        const tc = p.toolCall ?? {};
        const allowed = !!(p.options ?? []).find((o) => o.optionId === id)?.kind?.startsWith('allow');
        console.log(`[ACP 权限] ${allowed ? '同意' : '拒绝'} kind=${tc.kind ?? '-'} title=${JSON.stringify(tc.title ?? '')} raw=${JSON.stringify(tc.rawInput ?? null).slice(0, 300)}`);
        if (!allowed) denied.push(tc.title || tc.kind || '某个操作');
        return id;
      },
      onUpdate: (p) => {
        if (!collecting || p.sessionId !== sessionId) return;
        const u = p.update ?? {};
        if (u.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') text += u.content.text ?? '';
      },
    }), signal, async (c) => {
      let fresh = !sessionId;
      let available;
      if (sessionId) {
        try {
          available = (await openExisting(c, sessionId, session.cwd || cwd, signal))?.configOptions;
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
        available = r.configOptions;
      }
      await applyOptions(c, sessionId, config, signal, available);

      const prompt = fresh ? flatten(system, messages) : textOf(messages.at(-1));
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
      const note = denied.length ? `（工作台按「它要做的操作」的设置拒绝了：${[...new Set(denied)].join('；')}）` : '';
      return {
        text: [text.trim(), note].filter(Boolean).join('\n\n'),
        sessionId,
        usage: u ? { input: u.inputTokens ?? u.input_tokens, output: u.outputTokens ?? u.output_tokens } : undefined,
      };
    });
  },

  // 设置页「读取可选项」：可选的模型和推理强度。只读打开最近的已有会话（不发消息、不新建对话），
  // 读它的 configOptions；一个已有会话都打不开才新建一个空会话。App 的数据不碰（去掉 --app-data-dir）
  async listChoices({ config, signal }) {
    const cfg = { ...config, args: withoutAppDataDir(config.args) };
    return withAcp(clientOpts(cfg), signal, async (c) => {
      const close = (sessionId) => (c.can('close') ? c.request('session/close', { sessionId }, { timeoutMs: 10000 }).catch(() => {}) : null);
      let sessions = [];
      if (c.can('list')) {
        try { sessions = (await c.request('session/list', {}, { signal, timeoutMs: 60000 })).sessions ?? []; } catch { /* 新建 */ }
      }
      sessions.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
      for (const s of sessions.slice(0, 3)) {
        try {
          const r = await openExisting(c, s.sessionId, normalizeCwd(s.cwd) || workDir(cfg), signal);
          await close(s.sessionId);
          if (r?.configOptions) return pickChoices(r.configOptions);
        } catch { /* 比如被 dsh 桌面版占着：试下一个 */ }
      }
      const r = await c.request('session/new', { cwd: workDir(cfg), mcpServers: [] }, { signal, timeoutMs: 120000 });
      await close(r.sessionId);
      return pickChoices(r.configOptions);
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

// ACP 的 configOptions → 设置页的下拉选项（dsh 的模型是分组的，摊平）
export function pickChoices(configOptions = []) {
  const flat = (list = []) => list.flatMap((o) => (Array.isArray(o.options) ? flat(o.options) : [{ value: String(o.value), label: String(o.name ?? o.value) }]));
  const get = (cat) => flat(configOptions.find((o) => o.category === cat)?.options);
  return { model: get('model'), effort: get('thought_level') };
}

const CHOICE_CATEGORY = { model: ['model', '模型'], effort: ['thought_level', '推理强度'] };

async function applyOptions(c, sessionId, config, signal, available) {
  const lines = [...(config.configOptions ?? [])];
  for (const [key, [cat, label]] of Object.entries(CHOICE_CATEGORY)) {
    const v = String(config[key] ?? '').trim();
    if (!v) continue;
    const opt = (available ?? []).find((o) => o.category === cat);
    if (!opt) throw new Error(`这个 agent 不支持选${label}，到设置里改回「默认」`);
    lines.push(`${opt.id}=${v}`);
  }
  for (const line of lines) {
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

// 是不是 MCP 工具调用：标题像 mcp(服务器/工具)、mcp__服务器__工具，或参数里有 ServerName + ToolName
export function looksLikeMcp(tc = {}) {
  if (/^\s*mcp\s*[(:_]/i.test(String(tc.title ?? ''))) return true;
  const raw = tc.rawInput ?? {};
  return typeof raw === 'object' && raw !== null && 'ServerName' in raw && 'ToolName' in raw;
}

// 按设置回答 agent 的权限询问，返回选中的 optionId（null = 取消）
export function pickPermission(policy, params) {
  const opts = params.options ?? [];
  const allow = opts.find((o) => o.kind === 'allow_once') ?? opts.find((o) => o.kind === 'allow_always');
  const reject = opts.find((o) => o.kind === 'reject_once') ?? opts.find((o) => o.kind === 'reject_always');
  const kind = params.toolCall?.kind ?? 'other';
  // MCP 工具在 ACP 里一般报成 other（没有专门的种类），所以「只读 + MCP」= 除了危险的几类都同意
  const ok = policy === 'all' || (policy !== 'none' && READ_KINDS.has(kind)) || (policy === 'mcp' && (!DANGER_KINDS.has(kind) || looksLikeMcp(params.toolCall)));
  return (ok ? allow : reject)?.optionId ?? null;
}

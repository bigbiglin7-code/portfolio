// Claude Code 本体：每个工作台对话对应 Claude Code 的一个会话（--resume 接着聊），
// 会话存在本机 ~/.claude/projects，终端里 claude --resume 能接上。
//
// Remote Control（实测 2026-12-04，Claude Code 2.1.322）：
// - claude -p 会忽略 --remote-control（非交互模式），所以日常调用不带它
// - claude remote-control --session-id 只认 Remote Control 自己的会话号，不认本机会话
// - claude --resume <id> --remote-control <名字> 交互模式可以：会话带着全部历史出现在 Claude App 的 Code 标签
// 所以「在 Claude App 里接着聊」= 在电脑上开一个这样的窗口（openRemote）
import path from 'node:path';
import { run, flatten } from './cli.js';
import { TIMEOUT_FIELD } from './common.js';
import { openWindow, isAlive } from '../proc.js';
import { listClaudeSessions, readClaudeSession } from '../history/claude-files.js';

// 从 Claude Code 里启动时继承的标记会让子会话不保存记录，去掉
const CLEAN_ENV = { CLAUDECODE: null, CLAUDE_CODE_CHILD_SESSION: null, CLAUDE_CODE_ENTRYPOINT: null };

// 正在电脑上打开着的 Remote Control 窗口：会话 id → 进程号。开着时工作台不往这个会话里写
const openWindows = new Map();
export function remoteWindowOpen(sessionId) {
  const pid = openWindows.get(sessionId);
  if (pid && isAlive(pid)) return true;
  openWindows.delete(sessionId);
  return false;
}

const READONLY_ARGS = [
  '--allowedTools', 'Read,Glob,Grep,WebSearch,WebFetch',
  // 写文件以后统一走工作台审批，这里先禁止它自己改文件、跑命令
  '--disallowedTools', 'Edit,Write,NotebookEdit,Bash',
];

export default {
  type: 'claude-code',
  label: 'Claude Code + Remote Control',
  description: '调用本机 Claude Code。每个工作台对话是 Claude Code 里的一个会话，可以在终端用 claude --resume 接着聊；点「在 Claude App 里接着聊」会在电脑上开一个带 Remote Control 的窗口，会话就出现在 Claude App 的 Code 标签。Remote Control 需要用 claude.ai 订阅账号登录。',
  native: true,
  fields: [
    { key: 'command', label: '命令', type: 'text', required: true, default: 'claude', placeholder: 'claude' },
    { key: 'cwd', label: '工作目录', type: 'text', placeholder: 'D:\\AI工作区', help: '会话按工作目录保存；留空用工作台所在目录' },
    {
      key: 'tools', label: '权限', type: 'select', default: 'readonly',
      options: [
        { value: 'readonly', label: '只读：能读文件、搜索、上网，不能改文件、跑命令' },
        { value: 'default', label: '按 Claude Code 自己的设置' },
      ],
    },
    {
      key: 'remoteControl', label: '「在 Claude App 里接着聊」', type: 'select', default: 'on',
      options: [
        { value: 'on', label: '显示这个按钮' },
        { value: 'off', label: '不显示' },
      ],
      help: '点了会在电脑上开一个 Claude Code 窗口（claude --resume … --remote-control），窗口开着时会话出现在 Claude App 的 Code 标签。窗口开着期间工作台暂停往这个会话里发',
    },
    { key: 'rcName', label: 'Claude App 里显示的名字前缀', type: 'text', default: 'AI 工作台' },
    {
      key: 'model', label: '模型', type: 'choice',
      options: [
        { value: '', label: '默认（按 Claude Code 自己的设置）' },
        { value: 'fable', label: 'Fable（最强，额度用得快）' },
        { value: 'opus', label: 'Opus' },
        { value: 'sonnet', label: 'Sonnet' },
        { value: 'haiku', label: 'Haiku（快、省额度）' },
      ],
      help: '用订阅登录时消耗的是订阅额度',
    },
    {
      key: 'effort', label: '推理强度', type: 'choice',
      options: [
        { value: '', label: '默认（按 Claude Code 自己的设置）' },
        { value: 'low', label: 'low' }, { value: 'medium', label: 'medium' }, { value: 'high', label: 'high' },
        { value: 'xhigh', label: 'xhigh' }, { value: 'max', label: 'max（最慢、最费额度）' },
      ],
    },
    { key: 'extraArgs', label: '额外参数（每行一个）', type: 'lines' },
    { ...TIMEOUT_FIELD, default: 600 },
  ],

  async chat({ config, system, messages, signal, session }) {
    const sid = session?.sessionId;
    if (sid && remoteWindowOpen(sid)) {
      throw new Error('这个会话正在电脑上的 Claude Code 窗口里打开着（Remote Control）。在 Claude App 或那个窗口里接着聊，或者关掉那个窗口再在工作台里发');
    }
    const args = buildArgs(config, sid, session?.oneOff);
    const prompt = sid ? String(messages.at(-1)?.content ?? '') : flatten(system, messages);
    const { stdout, stderr, code } = await run(config.command || 'claude', args, { cwd: session?.cwd || workDir(config), stdin: prompt, signal, env: CLEAN_ENV });
    const data = parseResult(stdout);
    if (!data) {
      const tail = (stderr || stdout || '').trim().slice(-600);
      throw new Error(`Claude Code 没有返回结果（退出码 ${code}）${tail ? `：${tail}` : ''}`);
    }
    if (data.is_error) throw new Error(`Claude Code 报错：${data.result || data.subtype || '未知错误'}`);
    const u = data.usage ?? {};
    return {
      text: String(data.result ?? ''),
      sessionId: data.session_id ?? sid,
      costUsd: Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : undefined,
      usage: {
        input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output: u.output_tokens,
      },
    };
  },

  async listSessions({ config }) {
    return listClaudeSessions(workDir(config));
  },

  async readSession({ config, sessionId, cwd }) {
    return readClaudeSession(cwd || workDir(config), sessionId);
  },

  // 在电脑上开一个带 Remote Control 的 Claude Code 窗口，接着这个会话
  remoteEnabled: (config) => config.remoteControl !== 'off',
  async openRemote({ config, sessionId, cwd, title }) {
    if (process.platform !== 'win32') throw new Error('目前只支持在 Windows 上打开窗口');
    if (config.remoteControl === 'off') throw new Error('这个 agent 的设置里关掉了「在 Claude App 里接着聊」');
    if (remoteWindowOpen(sessionId)) return { already: true };
    const name = remoteName(config, title);
    const pid = await openWindow(config.command || 'claude', remoteArgs(config, sessionId, name), {
      cwd: cwd || workDir(config), env: CLEAN_ENV,
    });
    openWindows.set(sessionId, pid);
    return { opened: true, name };
  },
};

export function buildArgs(config, sessionId, oneOff = false) {
  const args = ['-p', '--output-format', 'json'];
  // 讨论里的一次性调用不存盘，免得 claude --resume 列表被讨论刷屏
  if (oneOff) args.push('--no-session-persistence');
  if (config.tools !== 'default') args.push(...READONLY_ARGS);
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  if (sessionId) args.push('--resume', sessionId);
  args.push(...(config.extraArgs ?? []));
  return args;
}

// 交互窗口：权限和日常调用一致（只读时同样禁止改文件、跑命令，也不用浏览器——浏览器能填表、点按钮）
export function remoteArgs(config, sessionId, name) {
  const args = ['--resume', sessionId, '--remote-control', name];
  if (config.tools !== 'default') args.push(...READONLY_ARGS, '--no-chrome');
  if (config.model) args.push('--model', config.model);
  if (config.effort) args.push('--effort', config.effort);
  return args;
}

function remoteName(config, title) {
  const prefix = String(config.rcName || 'AI 工作台').trim();
  const t = String(title ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return t ? `${prefix}：${t}` : prefix;
}

function workDir(config) {
  return path.resolve(String(config.cwd || '').trim() || process.cwd());
}

function parseResult(stdout) {
  const s = String(stdout ?? '').trim();
  try { return JSON.parse(s); } catch { /* 前面可能混了日志 */ }
  for (const line of s.split(/\r?\n/).reverse()) {
    try {
      const o = JSON.parse(line);
      if (o?.type === 'result') return o;
    } catch { /* 下一行 */ }
  }
  return null;
}

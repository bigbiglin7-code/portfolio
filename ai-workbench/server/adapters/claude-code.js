// Claude Code 本体：每个工作台对话对应 Claude Code 的一个会话（--resume 接着聊），
// 会话存在本机 ~/.claude/projects，用 claude --resume 或开了 Remote Control 的 Claude App 都能接上。
import path from 'node:path';
import { run, flatten } from './cli.js';
import { TIMEOUT_FIELD } from './common.js';
import { listClaudeSessions, readClaudeSession } from '../history/claude-files.js';

const READONLY_ARGS = [
  '--allowedTools', 'Read,Glob,Grep,WebSearch,WebFetch',
  // 写文件以后统一走工作台审批，这里先禁止它自己改文件、跑命令
  '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash',
];

export default {
  type: 'claude-code',
  label: 'Claude Code + Remote Control',
  description: '调用本机 Claude Code。每个工作台对话是 Claude Code 里的一个会话，可以在终端用 claude --resume 接着聊；开了 Remote Control 时也会出现在 Claude App 的 Code 标签。需要用 claude.ai 账号登录（API Key 登录不支持 Remote Control）。',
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
      key: 'remoteControl', label: 'Remote Control', type: 'select', default: 'on',
      options: [
        { value: 'on', label: '开（在 Claude App 的 Code 标签里能看到、接上）' },
        { value: 'off', label: '关' },
      ],
      help: '每次调用带 --remote-control。Claude Code 文档只写了交互模式支持它，非交互的 -p 模式是否生效还没在电脑上验证',
    },
    { key: 'rcName', label: 'Remote Control 里显示的名字', type: 'text', default: 'AI 工作台' },
    { key: 'model', label: '模型（可空）', type: 'text', placeholder: '留空用 Claude Code 的默认模型' },
    { key: 'extraArgs', label: '额外参数（每行一个）', type: 'lines' },
    { ...TIMEOUT_FIELD, default: 600 },
  ],

  async chat({ config, system, messages, signal, session }) {
    const sid = session?.sessionId;
    const args = buildArgs(config, sid);
    const prompt = sid ? String(messages.at(-1)?.content ?? '') : flatten(system, messages);
    const { stdout, stderr, code } = await run(config.command || 'claude', args, { cwd: workDir(config), stdin: prompt, signal });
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
};

export function buildArgs(config, sessionId) {
  const args = ['-p', '--output-format', 'json'];
  if (config.tools !== 'default') args.push(...READONLY_ARGS);
  if (config.model) args.push('--model', config.model);
  if (sessionId) args.push('--resume', sessionId);
  if (config.remoteControl !== 'off') args.push('--remote-control', config.rcName || 'AI 工作台');
  args.push(...(config.extraArgs ?? []));
  return args;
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

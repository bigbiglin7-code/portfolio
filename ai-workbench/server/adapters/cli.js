// 命令行 agent：直接调用电脑上装好的软件本体（Claude Code、Muse Code……）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { TIMEOUT_FIELD } from './common.js';

const IS_WIN = process.platform === 'win32';

export default {
  type: 'cli',
  label: '命令行（软件本体）',
  description: '调用电脑上安装的 agent 程序。参数里写 {prompt} 表示把消息放在参数里，否则通过标准输入传入。',
  fields: [
    { key: 'command', label: '命令', type: 'text', required: true, placeholder: 'claude' },
    { key: 'args', label: '参数（每行一个）', type: 'lines', help: '写 {prompt} 的那一行会被替换成消息内容' },
    {
      key: 'promptVia', label: '消息怎么传给它', type: 'select', default: 'stdin',
      options: [{ value: 'stdin', label: '标准输入（推荐）' }, { value: 'arg', label: '命令参数里的 {prompt}' }],
    },
    {
      key: 'outputFormat', label: '输出格式', type: 'select', default: 'text',
      options: [{ value: 'text', label: '纯文本' }, { value: 'json', label: 'JSON' }],
    },
    { key: 'resultField', label: 'JSON 中回答所在字段', type: 'text', default: 'result' },
    { key: 'costField', label: 'JSON 中花费字段（美元，可空）', type: 'text' },
    { key: 'cwd', label: '工作目录（agent 能读到的文件夹，可空）', type: 'text', placeholder: 'D:\\AI工作区' },
    TIMEOUT_FIELD,
  ],

  async chat({ config, system, messages, signal }) {
    const prompt = flatten(system, messages);
    const viaArg = config.promptVia === 'arg';
    let args = (config.args ?? []).map((a) => (viaArg ? a.replaceAll('{prompt}', prompt) : a));
    if (viaArg && !(config.args ?? []).some((a) => a.includes('{prompt}'))) args.push(prompt);

    const { stdout, stderr, code } = await run(config.command, args, {
      cwd: config.cwd || undefined,
      stdin: viaArg ? null : prompt,
      signal,
    });

    if (config.outputFormat === 'json') {
      const data = parseLastJson(stdout);
      if (data) {
        if (data.is_error) throw new Error(`${config.command} 报错：${pick(data, config.resultField) ?? JSON.stringify(data).slice(0, 300)}`);
        const text = pick(data, config.resultField || 'result');
        const cost = config.costField ? Number(pick(data, config.costField)) : undefined;
        if (code !== 0 && !text) throw new Error(errorText(config.command, code, stderr, stdout));
        return { text: String(text ?? ''), costUsd: Number.isFinite(cost) ? cost : undefined };
      }
    }
    if (code !== 0) throw new Error(errorText(config.command, code, stderr, stdout));
    return { text: stdout.trim() };
  },
};

// 把对话历史压成一段文字，命令行 agent 每次都是一次性调用
export function flatten(system, messages) {
  const parts = [];
  if (system) parts.push(`[背景说明]\n${system}`);
  const history = messages.slice(0, -1);
  if (history.length) {
    parts.push('[之前的对话]\n' + history.map((m) => `${m.role === 'user' ? '用户' : '你'}：${m.content}`).join('\n\n'));
  }
  const last = messages.at(-1);
  parts.push(history.length || system ? `[现在的消息]\n${last?.content ?? ''}` : String(last?.content ?? ''));
  return parts.join('\n\n');
}

function pick(obj, field) {
  return String(field || '').split('.').reduce((o, k) => (o == null ? o : o[k]), obj);
}

function parseLastJson(stdout) {
  const s = stdout.trim();
  try { return JSON.parse(s); } catch { /* 可能前面混了日志，取最后一行 */ }
  const lastLine = s.split(/\r?\n/).filter(Boolean).at(-1);
  try { return JSON.parse(lastLine); } catch { return null; }
}

function errorText(cmd, code, stderr, stdout) {
  const tail = (stderr || stdout || '').trim().slice(-600);
  return `${cmd} 退出码 ${code}${tail ? `：${tail}` : ''}`;
}

function run(command, args, { cwd, stdin, signal }) {
  return new Promise((resolve, reject) => {
    if (cwd && !fs.existsSync(cwd)) return reject(new Error(`工作目录不存在：${cwd}`));
    const { file, shell } = IS_WIN ? resolveWindows(command) : { file: command, shell: false };
    const finalArgs = shell ? args.map(winQuote) : args;
    let child;
    try {
      child = spawn(file, finalArgs, { cwd, shell, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) {
      return reject(e);
    }
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    const onAbort = () => killTree(child);
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => {
      signal?.removeEventListener('abort', onAbort);
      reject(e.code === 'ENOENT' ? new Error(`找不到命令「${command}」，确认它已安装并在 PATH 里`) : e);
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) return reject(signal.reason ?? new Error('已取消'));
      resolve({ stdout, stderr, code });
    });
    child.stdin.on('error', () => { /* 程序不读 stdin 时忽略 */ });
    if (stdin != null) child.stdin.end(stdin, 'utf8');
    else child.stdin.end();
  });
}

function killTree(child) {
  if (child.exitCode != null) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

// Windows：找到真实文件。.exe 直接运行；.cmd/.bat（npm 装的命令）只能经 cmd.exe 运行
function resolveWindows(command) {
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = /[\\/]/.test(command)
    ? [command]
    : (process.env.PATH || '').split(';').filter(Boolean).map((d) => path.join(d, command));
  for (const base of candidates) {
    for (const ext of ['', ...exts]) {
      const full = base + ext;
      if (ext === '' && !path.extname(base)) continue;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        return { file: full, shell: !/\.(exe|com)$/i.test(full) };
      }
    }
  }
  return { file: command, shell: true };
}

// cmd.exe 下的参数转义。换行无法经 cmd 传递，替换为空格（所以长消息推荐用标准输入）
function winQuote(a) {
  if (/^[\w\-.,:\/\\=@+]+$/.test(a)) return a;
  const s = a.replace(/\r?\n/g, ' ').replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${s}"`;
}

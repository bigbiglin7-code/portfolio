// 启动本机程序的公共部分（命令行、ACP、Claude Code 共用）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

// 启动一个程序。Windows 上 .cmd/.bat 只能经 cmd.exe 跑，参数要转义
// env 里值为 null 的键会从继承的环境变量里删掉
export function spawnCommand(command, args, { cwd, stdio = ['pipe', 'pipe', 'pipe'], env } = {}) {
  if (cwd && !fs.existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);
  const { file, shell } = IS_WIN ? resolveWindows(command) : { file: command, shell: false };
  const finalArgs = shell ? args.map(winQuote) : args;
  return spawn(file, finalArgs, { cwd, shell, windowsHide: true, stdio, env: mergeEnv(env) });
}

// 在电脑上开一个独立的终端窗口跑交互程序，返回它的进程号。
// 不能用 spawn 的 detached：那样程序的输入输出接的是空设备而不是新窗口，交互程序会直接退出。
// 所以交给 PowerShell 的 Start-Process（和双击运行一样，会得到自己的控制台窗口）。
export function openWindow(command, args, { cwd, env } = {}) {
  if (!IS_WIN) return Promise.reject(new Error('目前只支持在 Windows 上打开窗口'));
  if (cwd && !fs.existsSync(cwd)) return Promise.reject(new Error(`工作目录不存在：${cwd}`));
  const resolved = resolveWindows(command).file.replace(/^"|"$/g, '');
  const ps = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const script = [
    `$p = Start-Process -FilePath ${ps(resolved)} -ArgumentList ${ps(args.map(argvQuote).join(' '))}`,
    cwd ? `-WorkingDirectory ${ps(cwd)}` : '',
    '-PassThru; [Console]::Out.Write($p.Id)',
  ].join(' ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      windowsHide: true, env: mergeEnv(env), stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', () => {
      const pid = Number(out.trim());
      if (Number.isInteger(pid) && pid > 0) resolve(pid);
      else reject(/找不到|cannot find|not find/i.test(err) ? notFoundError(command) : new Error(`打不开窗口：${err.trim().slice(-300) || '未知原因'}`));
    });
  });
}

export function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Windows 程序命令行的参数转义（CreateProcess 规则，不经 cmd.exe）
export function argvQuote(a) {
  const s = String(a);
  if (s && !/[\s"]/.test(s)) return s;
  return `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

function mergeEnv(env) {
  if (!env) return undefined;
  const out = { ...process.env };
  for (const [k, v] of Object.entries(env)) {
    if (v == null) delete out[k];
    else out[k] = v;
  }
  return out;
}

export function notFoundError(command) {
  return new Error(`找不到命令「${command}」，确认它已安装并在 PATH 里`);
}

// Windows 的 cmd.exe 用系统代码页报“不是内部或外部命令”，直接透出会是乱码
export function looksLikeNotFound(text) {
  return /不是内部或外部命令|is not recognized as an internal or external command/i.test(String(text ?? ''));
}

export function killTree(child) {
  if (!child || child.exitCode != null) return;
  if (IS_WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  else child.kill('SIGTERM');
}

// Windows：找到真实文件。.exe 直接运行；.cmd/.bat（npm 装的命令、dsh.cmd）只能经 cmd.exe 运行
export function resolveWindows(command) {
  const exts = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
  const candidates = /[\\/]/.test(command)
    ? [command]
    : (process.env.PATH || '').split(';').filter(Boolean).map((d) => path.join(d, command));
  for (const base of candidates) {
    for (const ext of ['', ...exts]) {
      const full = base + ext;
      if (ext === '' && !path.extname(base)) continue;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        const isExe = /\.(exe|com)$/i.test(full);
        // 经 cmd.exe 跑时路径必须带引号（安装目录里常有空格）
        return { file: isExe ? full : `"${full}"`, shell: !isExe };
      }
    }
  }
  // 找不到就交给 spawn 抛 ENOENT，别让 cmd.exe 用 GBK 报一段乱码
  return { file: command, shell: false };
}

// cmd.exe 下的参数转义。换行无法经 cmd 传递，替换为空格（所以长消息推荐用标准输入）
export function winQuote(a) {
  if (/^[\w\-.,:\/\\=@+]+$/.test(a)) return a;
  const s = a.replace(/\r?\n/g, ' ').replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${s}"`;
}

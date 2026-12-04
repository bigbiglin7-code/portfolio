// 启动本机程序的公共部分（命令行、ACP、Claude Code 共用）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const IS_WIN = process.platform === 'win32';

// 启动一个程序。Windows 上 .cmd/.bat 只能经 cmd.exe 跑，参数要转义
export function spawnCommand(command, args, { cwd, stdio = ['pipe', 'pipe', 'pipe'], env } = {}) {
  if (cwd && !fs.existsSync(cwd)) throw new Error(`工作目录不存在：${cwd}`);
  const { file, shell } = IS_WIN ? resolveWindows(command) : { file: command, shell: false };
  const finalArgs = shell ? args.map(winQuote) : args;
  return spawn(file, finalArgs, { cwd, shell, windowsHide: true, stdio, env: env ? { ...process.env, ...env } : undefined });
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

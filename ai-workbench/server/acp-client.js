// Agent Client Protocol（ACP）客户端：启动 agent 程序，通过标准输入输出说 JSON-RPC 2.0（一行一条）。
// 规范：https://agentclientprotocol.com 。dsh（dsh --profile acp）和 Antigravity（agy acp）都用它。
import { spawnCommand, killTree, notFoundError, looksLikeNotFound } from './proc.js';

export const PROTOCOL_VERSION = 1;

export class AcpClient {
  constructor({ command, args = [], cwd, env, onUpdate, onPermission }) {
    Object.assign(this, { command, args, cwd, env });
    this.onUpdate = onUpdate ?? (() => {});
    this.onPermission = onPermission ?? (() => null);
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
    this.closed = false;
  }

  start() {
    this.child = spawnCommand(this.command, this.args, { cwd: this.cwd, env: this.env });
    let buf = '';
    this.child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.#onLine(line);
      }
    });
    this.child.stderr.setEncoding('utf8').on('data', (d) => {
      this.stderr = (this.stderr + d).slice(-4000);
    });
    this.child.stdin.on('error', () => { /* 进程已退出 */ });
    this.child.on('error', (e) => this.#failAll(e.code === 'ENOENT' ? notFoundError(this.command) : e));
    this.child.on('close', (code) => {
      this.closed = true;
      this.#failAll(this.#exitError(code));
    });
  }

  #exitError(code) {
    if (looksLikeNotFound(this.stderr)) return notFoundError(this.command);
    const tail = this.stderr.trim().split(/\r?\n/).slice(-6).join('\n').slice(-600);
    return new Error(`${this.command} 退出了（退出码 ${code}）${tail ? `：${tail}` : ''}`);
  }

  #failAll(err) {
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  #write(obj) {
    if (this.closed) return;
    this.child.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  #onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; } // 混进来的日志行
    if (msg.method && msg.id != null) return this.#onRequest(msg);
    if (msg.method) {
      if (msg.method === 'session/update') this.onUpdate(msg.params ?? {});
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) {
      const e = new Error(acpErrorText(msg.error));
      e.code = msg.error.code;
      e.data = msg.error.data;
      p.reject(e);
    } else {
      p.resolve(msg.result ?? {});
    }
  }

  // agent 发来的请求：只处理权限询问；文件和终端能力在 initialize 里声明了不提供
  async #onRequest(msg) {
    const reply = (body) => this.#write({ jsonrpc: '2.0', id: msg.id, ...body });
    if (msg.method === 'session/request_permission') {
      try {
        const optionId = await this.onPermission(msg.params ?? {});
        reply({ result: { outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' } } });
      } catch (e) {
        reply({ error: { code: -32603, message: String(e.message ?? e) } });
      }
      return;
    }
    reply({ error: { code: -32601, message: `AI 工作台不支持 ${msg.method}` } });
  }

  request(method, params, { signal, timeoutMs } = {}) {
    if (this.closed) return Promise.reject(this.#exitError(this.child?.exitCode));
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      let timer;
      const done = (fn) => (v) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        fn(v);
      };
      const onAbort = () => {
        this.pending.delete(id);
        done(reject)(signal.reason ?? new Error('已取消'));
      };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      if (timeoutMs) timer = setTimeout(() => { this.pending.delete(id); done(reject)(new Error(`${method} 超时`)); }, timeoutMs);
      if (signal?.aborted) return onAbort();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params) {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  async initialize(signal) {
    const r = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'ai-workbench', title: 'AI 工作台', version: '0.2.0' },
    }, { signal, timeoutMs: 120000 });
    this.capabilities = r.agentCapabilities ?? {};
    this.authMethods = r.authMethods ?? [];
    return r;
  }

  can(name) {
    const sc = this.capabilities.sessionCapabilities ?? {};
    if (name === 'load') return !!(this.capabilities.loadSession || sc.load);
    return !!sc[name];
  }

  // 关掉：先让它自己退，1.5 秒还没退就强杀
  close() {
    if (this.closed || !this.child) return;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    const c = this.child;
    setTimeout(() => killTree(c), 1500).unref();
  }

  kill() {
    killTree(this.child);
  }
}

// 启动 → initialize → 执行 fn → 关闭。每次调用一个进程，省得长期占着会话（同一会话不能两边同时写）
export async function withAcp(opts, signal, fn) {
  const client = new AcpClient(opts);
  client.start();
  const onAbort = () => client.kill();
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    await client.initialize(signal);
    return await fn(client);
  } catch (e) {
    throw explainAuth(e, client);
  } finally {
    signal?.removeEventListener('abort', onAbort);
    client.close();
  }
}

// 没登录时给出能照做的提示
// 「Internal error」这种笼统的报错，把 data.details 里的具体原因带上；常见的再翻成人话
export function acpErrorText(err) {
  const base = err?.message || `ACP 错误 ${err?.code}`;
  const details = typeof err?.data === 'string' ? err.data : err?.data?.details ?? err?.data?.message;
  if (/already owned by an active write handle/i.test(String(details))) {
    return '这个会话被 dsh 桌面版占着（桌面版这次运行中打开过的会话，切到别的会话也不会放开），两边不能同时写。关掉桌面版后再发';
  }
  return details && !base.includes(details) ? `${base}：${details}` : base;
}

function explainAuth(e, client) {
  const msg = String(e?.message ?? '');
  if (e?.code === -32000 || /auth|login|unauthenticated|credential/i.test(msg)) {
    const how = client.authMethods?.length ? `（可用的登录方式：${client.authMethods.map((m) => m.name).join('、')}）` : '';
    return new Error(`${msg}\n需要先登录：在终端运行 ${client.command} 的登录命令（Antigravity 是「agy acp --login」）${how}`);
  }
  return e;
}

// WhatsApp「已关联设备」连接：工作台像 WhatsApp 电脑版一样登录你的账号，给 Muse 发消息、收回复。
//
// 注意：这是非官方方式，违反 WhatsApp 的自动化条款，有封号风险（用户已知悉并接受）。
// 所以：只在你发消息时才发，一次一条；不群发、不自动回复别人。
//
// 真正连 WhatsApp 的是 tools/wa-bridge（Go 写的小程序，用 whatsmeow 库）：Muse 是 WhatsApp 的官方机器人，
// 它的回复和发给它的消息都多一层加密，只有 whatsmeow 支持。工作台通过标准输入 / 输出和它说话（一行一个 JSON）。
//
// 登录信息存在 data/whatsapp/wa.db；只记录被设成 agent 的那几个聊天的内容（data/whatsapp/messages.jsonl）。
// 另外 data/whatsapp/chats.json 记最近有消息往来的聊天（名字 + 前 40 个字），只用来在设置里选 Muse 的对话。
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const MAX_LOG = 2000;
const MAX_CHATS = 200;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// WhatsApp 里的 Muse（Meta 的官方机器人）
export const MUSE_JID = '1807055946647697@bot';

export function toJid(to) {
  const s = String(to ?? '').trim();
  if (!s) return '';
  if (s.toLowerCase() === 'muse') return MUSE_JID;
  if (s.includes('@')) return s;
  const digits = s.replace(/[^\d]/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

const SKIP_KEYS = new Set(['messageContextInfo', 'contextInfo', 'botMetadata']);

// 从各种消息外壳里挖出文字（普通、引用回复、图片说明、机器人消息……）
export function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.conversation === 'string') return message.conversation;
  if (typeof message.text === 'string') return message.text;
  if (typeof message.caption === 'string') return message.caption;
  if (typeof message.messageText === 'string') return message.messageText;
  // Muse 的回复：richResponseMessage.unifiedResponse.data 是 base64 的 JSON，正文在 sections[].view_model 里的 text
  const unified = message.richResponseMessage?.unifiedResponse?.data ?? message.unifiedResponse?.data;
  if (typeof unified === 'string') {
    const t = unifiedText(unified);
    if (t) return t;
  }
  // 旧式的「富文本」回复：几段拼起来
  const subs = message.richResponseMessage?.submessages;
  if (Array.isArray(subs)) {
    const t = subs.map((s) => extractText(s)).filter(Boolean).join('\n\n');
    if (t) return t;
  }
  for (const [k, v] of Object.entries(message)) {
    if (SKIP_KEYS.has(k)) continue;
    if (v && typeof v === 'object') {
      const t = extractText(v.message ?? v);
      if (t) return t;
    }
  }
  return '';
}

function unifiedText(b64) {
  let doc;
  try { doc = JSON.parse(Buffer.from(b64, 'base64').toString('utf8')); } catch { return ''; }
  const out = [];
  const walk = (v) => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!v || typeof v !== 'object') return;
    if (typeof v.text === 'string' && (!v.__typename || /Text/i.test(v.__typename))) { out.push(v.text); return; }
    for (const x of Object.values(v)) walk(x);
  };
  walk(doc.sections ?? doc);
  return out.filter(Boolean).join('\n\n').trim();
}

// 被编辑过的消息：返回 { editOf, text }
function editInfo(message) {
  const pm = message?.protocolMessage ?? message?.editedMessage?.message?.protocolMessage;
  const id = pm?.key?.ID ?? pm?.key?.id;
  if (pm?.editedMessage && id) return { editOf: id, text: extractText(pm.editedMessage) };
  return null;
}

// 代理：WHATSAPP_PROXY（填 off 表示不用代理），否则用系统的 HTTPS_PROXY / HTTP_PROXY
export function proxyUrl(env = process.env) {
  const v = String(env.WHATSAPP_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '').trim();
  return !v || v.toLowerCase() === 'off' ? null : v;
}

// 桥接程序的位置：WHATSAPP_BRIDGE，否则 tools/wa-bridge/wa-bridge(.exe)
export function bridgePath(env = process.env) {
  if (env.WHATSAPP_BRIDGE) return env.WHATSAPP_BRIDGE;
  return path.join(ROOT, 'tools', 'wa-bridge', process.platform === 'win32' ? 'wa-bridge.exe' : 'wa-bridge');
}

export class WhatsAppLink extends EventEmitter {
  constructor(dataDir, { bridge } = {}) {
    super();
    this.dir = path.join(dataDir, 'whatsapp');
    this.dbFile = path.join(this.dir, 'wa.db');
    this.meFile = path.join(this.dir, 'me.json'); // 关联成功后写：自己的号码和 LID
    this.logFile = path.join(this.dir, 'messages.jsonl');
    this.debugFile = path.join(this.dir, 'debug.log');
    this.bridge = bridge ?? bridgePath();
    this.state = { status: 'off' };
    this.watched = new Set();
    this.chatsFile = path.join(this.dir, 'chats.json');
    this.chats = this.#loadChats(); // 最近有消息往来的聊天（只记名字和一句预览），用来在设置里选 Muse 的对话
    this.proc = null;
    this.stopped = false;
    this.pending = new Map(); // 发给桥接程序的命令，等结果
    this.seq = 0;
    this.stderrTail = [];
  }

  #loadChats() {
    try {
      const list = JSON.parse(fs.readFileSync(this.chatsFile, 'utf8'));
      return new Map(list.map((c) => [c.jid, c]));
    } catch { return new Map(); }
  }

  #saveChatsSoon() {
    if (this.chatsTimer) return;
    this.chatsTimer = setTimeout(() => {
      this.chatsTimer = null;
      try {
        fs.mkdirSync(this.dir, { recursive: true });
        fs.writeFileSync(this.chatsFile, JSON.stringify(this.recentChats(MAX_CHATS)));
      } catch { /* 下次再存 */ }
    }, 1000);
    this.chatsTimer.unref?.();
  }

  // 记下一个聊天：名字（对方的昵称 / 认证名）、最后一条的时间和前几个字
  noteChat(jid, { name, ts, preview } = {}) {
    if (!jid || /@(g\.us|broadcast|newsletter)$/.test(jid) || jid === 'status@broadcast') return;
    const prev = this.chats.get(jid) ?? { jid };
    const next = { ...prev };
    if (name) next.name = String(name).slice(0, 60);
    else if (jid === MUSE_JID && !next.name) next.name = 'Muse';
    if (ts && ts >= (prev.ts ?? 0)) {
      next.ts = ts;
      if (preview) next.preview = String(preview).replace(/\s+/g, ' ').slice(0, 40);
    }
    this.chats.set(jid, next);
    this.#saveChatsSoon();
  }

  recentChats(limit = 30) {
    const mine = [this.state.me, this.state.lid].map((j) => String(j ?? '').split(':')[0].split('@')[0]).filter(Boolean);
    return [...this.chats.values()]
      .filter((c) => !mine.some((m) => c.jid.startsWith(`${m}@`)))
      .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
      .slice(0, limit);
  }

  linked() {
    return fs.existsSync(this.meFile);
  }

  publicState() {
    return { ...this.state, linked: this.linked() };
  }

  #set(patch) {
    this.state = { ...this.state, ...patch };
    this.emit('state', this.publicState());
  }

  watch(jid) {
    if (jid) this.watched.add(jid);
  }

  async connect() {
    if (this.proc && ['connecting', 'qr', 'open'].includes(this.state.status)) return this.publicState();
    if (!fs.existsSync(this.bridge)) {
      throw new Error('没找到 WhatsApp 桥接程序：先在 tools/wa-bridge 里运行 go build（见 README）');
    }
    this.stopped = false;
    fs.mkdirSync(this.dir, { recursive: true });
    const proxy = proxyUrl();
    const args = ['-db', this.dbFile, ...(proxy ? ['-proxy', proxy] : []), ...(process.env.WHATSAPP_DEBUG ? ['-debug'] : [])];
    const proc = spawn(this.bridge, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.proc = proc;
    this.#set({ status: 'connecting', qr: null, qrText: null, error: null });
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      if (proc !== this.proc) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      this.handleBridgeEvent(ev);
    });
    readline.createInterface({ input: proc.stderr }).on('line', (line) => {
      this.stderrTail = [...this.stderrTail.slice(-19), line];
      if (process.env.WHATSAPP_DEBUG) {
        try { fs.appendFileSync(this.debugFile, `${line}\n`); } catch { /* 忽略 */ }
      }
    });
    proc.on('error', (e) => {
      if (proc !== this.proc) return;
      this.proc = null;
      this.#set({ status: 'error', error: `桥接程序启动失败：${e.message}` });
    });
    proc.on('exit', (code) => {
      if (proc !== this.proc) return;
      this.proc = null;
      for (const [, p] of this.pending) p.reject(new Error('WhatsApp 桥接程序退出了'));
      this.pending.clear();
      if (this.state.status === 'logged-out') return;
      if (this.stopped) {
        if (this.state.status !== 'error') this.#set({ status: 'off', qr: null, qrText: null });
        return;
      }
      const why = code ? `桥接程序退出（${code}）：${this.stderrTail.slice(-3).join(' ')}` : null;
      this.#set({ status: 'connecting', error: why });
      setTimeout(() => {
        if (!this.stopped && !this.proc) this.connect().catch((e) => this.#set({ status: 'error', error: e.message }));
      }, 5000).unref();
    });
    return this.publicState();
  }

  // 桥接程序发来的一个事件（单独拿出来，方便测试）
  async handleBridgeEvent(ev) {
    switch (ev?.type) {
      case 'qr': {
        let qr = null;
        try { qr = await (await import('qrcode')).default.toDataURL(ev.code, { margin: 1, width: 280 }); } catch { /* 前端会显示原文 */ }
        this.#set({ status: 'qr', qr, qrText: ev.code, error: null });
        break;
      }
      case 'qr_end':
        // 二维码过期（没人扫）：停下，等用户再点「连接」
        if (ev.event !== 'success') {
          this.stop();
          this.#set({ status: 'error', qr: null, qrText: null, error: '二维码过期了，点「连接」重新生成' });
        }
        break;
      case 'paired':
        // 扫码成功；WhatsApp 会让它断开重连一次，连上后才是 open
        try {
          fs.mkdirSync(this.dir, { recursive: true });
          fs.writeFileSync(this.meFile, JSON.stringify({ me: ev.me ?? null, lid: null }));
        } catch { /* 连上再写 */ }
        this.#set({ status: 'connecting', qr: null, qrText: null, me: ev.me ?? null, error: null });
        break;
      case 'connected':
        try {
          fs.mkdirSync(this.dir, { recursive: true });
          fs.writeFileSync(this.meFile, JSON.stringify({ me: ev.me ?? null, lid: ev.lid ?? null }));
        } catch { /* 下次连上再写 */ }
        this.#set({ status: 'open', qr: null, qrText: null, me: ev.me ?? null, lid: ev.lid ?? null, error: null });
        break;
      case 'disconnected':
        if (this.state.status === 'open') this.#set({ status: 'connecting' });
        break;
      case 'logged_out':
        try { fs.rmSync(this.meFile, { force: true }); } catch { /* ignore */ }
        this.#set({ status: 'logged-out', qr: null, qrText: null, me: null, lid: null, error: '已退出关联，要重新扫码' });
        this.stop().then(() => this.#forget());
        break;
      case 'result': {
        const p = this.pending.get(ev.req);
        if (!p) break;
        this.pending.delete(ev.req);
        if (ev.ok) p.resolve(ev);
        else p.reject(new Error(ev.error || 'WhatsApp 出错了'));
        break;
      }
      case 'fatal':
        this.#set({ status: 'error', error: ev.error });
        break;
      case 'error':
        this.#set({ error: ev.error });
        break;
      case 'message':
        this.#onMessage(ev);
        break;
      default:
    }
  }

  #onMessage(ev) {
    if (process.env.WHATSAPP_DEBUG) {
      try { fs.appendFileSync(this.debugFile, `${JSON.stringify(ev).slice(0, 4000)}\n`); } catch { /* 忽略 */ }
    }
    const edit = editInfo(ev.message);
    const text = edit ? edit.text : extractText(ev.message);
    const ts = ev.ts || Date.now();
    // 机器人边写边改：第一条之后的每一条都指向第一条的 id（botEditTarget），整段替换
    const id = ev.botEditTarget || edit?.editOf || ev.id;
    if (text) this.noteChat(ev.chat, { name: ev.fromMe ? undefined : ev.pushName, ts, preview: text });
    if (!this.watched.has(ev.chat) || !text) return;
    const rec = { chat: ev.chat, id, fromMe: !!ev.fromMe, text, ts, edit: id !== ev.id };
    const botDone = ev.botEdit === 'last' || ev.botEdit === 'full';
    if (ev.botEdit !== 'inner') this.#log(rec); // 中间的草稿不记，记开头和最终稿
    this.emit('message', { ...rec, bot: !!ev.botEdit, botDone });
    // 没有人在等这个聊天的回复：比如 Muse 先回一句「我去查一下」，过一两分钟才发正文；
    // 或者你在手机上直接跟它聊。交给工作台放进最近跟它聊的那个对话
    if (!this.#active.get(ev.chat)) this.emit('stray', { ...rec, bot: !!ev.botEdit, botDone });
  }

  #log(rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.logFile, `${JSON.stringify(rec)}\n`);
  }

  #forget() {
    for (const f of [this.dbFile, `${this.dbFile}-wal`, `${this.dbFile}-shm`, this.meFile]) {
      try { fs.rmSync(f, { force: true }); } catch { /* 可能还被占着 */ }
    }
  }

  #cmd(cmd, args = {}, timeoutMs = 70000) {
    if (!this.proc) return Promise.reject(new Error('WhatsApp 没连上'));
    const req = String(++this.seq);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(req); reject(new Error('WhatsApp 没有回应')); }, timeoutMs);
      this.pending.set(req, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.proc.stdin.write(`${JSON.stringify({ cmd, req, ...args })}\n`);
    });
  }

  async #ready(timeoutMs = 40000) {
    if (this.state.status === 'open' && this.proc) return;
    if (!this.linked()) throw new Error('WhatsApp 还没关联：到 设置 → WhatsApp 扫码');
    await this.connect();
    if (this.state.status === 'open') return;
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off('state', on); reject(new Error('WhatsApp 连不上（40 秒）')); }, timeoutMs);
      const on = (s) => {
        if (s.status === 'open') { clearTimeout(t); this.off('state', on); resolve(); }
        if (['logged-out', 'qr', 'error'].includes(s.status)) {
          clearTimeout(t); this.off('state', on);
          reject(new Error(s.status === 'error' ? `WhatsApp 出错：${s.error}` : 'WhatsApp 关联失效了，到 设置 → WhatsApp 重新扫码'));
        }
      };
      this.on('state', on);
    });
  }

  // 发一条，然后等对方说完：机器人发出最终稿就算完，其他人 quietMs 内没有新消息就算说完
  // 同一个聊天一次只问一条（比如讨论里的 Muse 和你手动发给 Muse 的同时进来），不然回复会串
  #queues = new Map();
  #active = new Map(); // jid -> 正在等回复的提问数
  ask(to, text, opts = {}) {
    const jid = toJid(to);
    if (!jid) return Promise.reject(new Error('没填 WhatsApp 号码'));
    const prev = this.#queues.get(jid) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(() => {
      if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('已取消');
      return this.#ask(jid, text, opts);
    });
    const tail = run.catch(() => {});
    this.#queues.set(jid, tail);
    tail.then(() => { if (this.#queues.get(jid) === tail) this.#queues.delete(jid); });
    return run;
  }

  async #ask(jid, text, { quietMs = 8000, signal, files = [] } = {}) {
    this.watch(jid);
    await this.#ready();
    const parts = new Map();
    let timer;
    let cleanup;
    let done = false;
    this.#active.set(jid, (this.#active.get(jid) ?? 0) + 1);
    const result = new Promise((resolve, reject) => {
      const finish = () => { cleanup(); resolve([...parts.values()].join('\n\n').trim()); };
      const onMsg = (rec) => {
        if (rec.chat !== jid || rec.fromMe) return;
        parts.set(rec.id, rec.text);
        clearTimeout(timer);
        timer = setTimeout(finish, rec.botDone ? Math.min(quietMs, 2000) : quietMs);
      };
      const onAbort = () => { cleanup(); reject(signal.reason ?? new Error('已取消')); };
      cleanup = () => {
        if (done) return;
        done = true;
        const n = (this.#active.get(jid) ?? 1) - 1;
        if (n > 0) this.#active.set(jid, n); else this.#active.delete(jid);
        clearTimeout(timer);
        this.off('message', onMsg);
        signal?.removeEventListener('abort', onAbort);
      };
      this.on('message', onMsg);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      // 附件一个一个发（图片 / 文件），文字跟在最后一个附件上当说明；没附件就只发文字
      for (const [i, f] of files.entries()) {
        const caption = i === files.length - 1 ? text : '';
        const sent = await this.#cmd('send', { to: jid, text: caption, file: f.path, mime: f.mime, name: f.name }, 6 * 60 * 1000);
        this.#log({ chat: jid, id: sent?.id ?? null, fromMe: true, text: `[附件：${f.name}]${caption ? ` ${caption}` : ''}`, ts: sent?.ts || Date.now() });
      }
      if (!files.length) {
        const sent = await this.#cmd('send', { to: jid, text });
        this.#log({ chat: jid, id: sent?.id ?? null, fromMe: true, text, ts: sent?.ts || Date.now() });
      }
    } catch (e) {
      cleanup();
      throw e;
    }
    return result;
  }

  history(to) {
    const jid = toJid(to);
    let lines = [];
    try { lines = fs.readFileSync(this.logFile, 'utf8').split('\n'); } catch { return []; }
    const byId = new Map();
    const order = [];
    for (const line of lines.slice(-MAX_LOG * 4)) {
      let r;
      try { r = JSON.parse(line); } catch { continue; }
      if (r.chat !== jid) continue;
      const key = r.id ?? `${r.ts}-${order.length}`;
      if (!byId.has(key)) order.push(key);
      byId.set(key, r.edit && byId.has(key) ? { ...byId.get(key), text: r.text } : r);
    }
    return order.map((k) => byId.get(k)).sort((a, b) => a.ts - b.ts).slice(-MAX_LOG)
      .map((r) => ({ role: r.fromMe ? 'user' : 'assistant', text: r.text, ts: r.ts }));
  }

  // 退出关联：手机上「已关联设备」里这一台会消失；本地登录信息删掉
  async logout() {
    let note = null;
    if (this.linked()) {
      try {
        await this.#ready(30000);
        await this.#cmd('logout', {}, 30000);
      } catch (e) {
        note = `本地已退出，但没能通知 WhatsApp（${e.message}）：请在手机 WhatsApp → 已关联设备 里手动退出这一台`;
      }
    }
    await this.stop(); // 等它退出，数据库文件才删得掉
    this.#forget();
    this.#set({ status: 'off', qr: null, qrText: null, me: null, lid: null, error: note });
  }

  // 关掉桥接程序；返回的 Promise 在它退出后完成
  stop() {
    this.stopped = true;
    const proc = this.proc;
    if (!proc || proc.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setTimeout(() => { try { proc.kill(); } catch { /* 已退出 */ } }, 2000);
      proc.once('exit', () => { clearTimeout(t); resolve(); });
      try { proc.stdin.end(); } catch { /* ignore */ }
    });
  }
}

// 全进程共用一个连接；测试时可以换成假的
let link = null;
export function getWhatsApp() {
  if (!link) throw new Error('WhatsApp 连接还没初始化');
  return link;
}
export function setWhatsApp(l) {
  link = l;
}

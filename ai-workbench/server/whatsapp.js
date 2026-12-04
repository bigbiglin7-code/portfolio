// WhatsApp「已关联设备」连接：工作台像 WhatsApp 电脑版一样登录你的账号，给 Muse 发消息、收回复。
//
// 注意：这是非官方方式（Baileys 库），违反 WhatsApp 的自动化条款，有封号风险（用户已知悉并接受）。
// 所以：只在你发消息时才发，一次一条；不群发、不自动回复别人。
//
// 登录信息存在 data/whatsapp/auth；只记录被设成 agent 的那几个聊天（data/whatsapp/messages.jsonl）。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_LOG = 2000;

export function toJid(to) {
  const s = String(to ?? '').trim();
  if (!s) return '';
  if (s.includes('@')) return s;
  const digits = s.replace(/[^\d]/g, '');
  return digits ? `${digits}@s.whatsapp.net` : '';
}

// 从各种消息外壳里挖出文字（普通、引用回复、图片说明、机器人消息……）
export function extractText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.conversation === 'string') return message.conversation;
  if (typeof message.text === 'string') return message.text;
  if (typeof message.caption === 'string') return message.caption;
  for (const v of Object.values(message)) {
    if (v && typeof v === 'object') {
      const t = extractText(v.message ?? v);
      if (t) return t;
    }
  }
  return '';
}

// 被编辑过的消息（机器人常用“边写边改”的方式输出）：返回 { editOf, text }
function editInfo(message) {
  const pm = message?.protocolMessage ?? message?.editedMessage?.message?.protocolMessage;
  if (pm?.editedMessage && pm.key?.id) return { editOf: pm.key.id, text: extractText(pm.editedMessage) };
  return null;
}

const silentLogger = {
  level: 'silent',
  child() { return silentLogger; },
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
};

export class WhatsAppLink extends EventEmitter {
  constructor(dataDir) {
    super();
    this.dir = path.join(dataDir, 'whatsapp');
    this.authDir = path.join(this.dir, 'auth');
    this.logFile = path.join(this.dir, 'messages.jsonl');
    this.state = { status: 'off' };
    this.watched = new Set();
    this.aliases = new Map(); // 别名 jid（新版 WhatsApp 的 @lid）-> 号码 jid
    this.sock = null;
    this.stopped = false;
  }

  linked() {
    return fs.existsSync(path.join(this.authDir, 'creds.json'));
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

  #chatOf(key) {
    for (const j of [key?.remoteJid, key?.remoteJidAlt]) {
      if (!j) continue;
      const real = this.aliases.get(j) ?? j;
      if (this.watched.has(real)) return real;
    }
    return null;
  }

  async connect() {
    if (this.sock && ['connecting', 'qr', 'open'].includes(this.state.status)) return this.publicState();
    this.stopped = false;
    let B;
    try {
      B = await import('@whiskeysockets/baileys');
    } catch {
      throw new Error('没装 WhatsApp 组件：在工作台目录运行 npm install');
    }
    fs.mkdirSync(this.authDir, { recursive: true });
    const { state, saveCreds } = await B.useMultiFileAuthState(this.authDir);
    let version;
    try { version = (await B.fetchLatestBaileysVersion()).version; } catch { /* 用库自带的版本号 */ }
    this.#set({ status: 'connecting', qr: null, error: null });
    const sock = B.default({
      auth: state,
      logger: silentLogger,
      browser: B.Browsers?.windows?.('Desktop') ?? ['AI 工作台', 'Chrome', '1.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      ...(version ? { version } : {}),
    });
    this.sock = sock;
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async (u) => {
      if (sock !== this.sock) return;
      if (u.qr) {
        let qr = null;
        try { qr = await (await import('qrcode')).default.toDataURL(u.qr, { margin: 1, width: 280 }); } catch { /* 前端会显示原文 */ }
        this.#set({ status: 'qr', qr, qrText: u.qr });
      }
      if (u.connection === 'open') {
        this.#set({ status: 'open', qr: null, qrText: null, me: sock.user?.id ?? null, error: null });
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        this.sock = null;
        if (code === B.DisconnectReason?.loggedOut) {
          fs.rmSync(this.authDir, { recursive: true, force: true });
          this.#set({ status: 'logged-out', qr: null, error: '已在手机上退出关联，要重新扫码' });
        } else if (!this.stopped) {
          this.#set({ status: 'connecting', error: u.lastDisconnect?.error?.message ?? null });
          setTimeout(() => this.connect().catch((e) => this.#set({ status: 'error', error: e.message })), code === 515 ? 200 : 3000).unref();
        } else {
          this.#set({ status: 'off' });
        }
      }
    });
    sock.ev.on('messages.upsert', ({ messages }) => { for (const m of messages ?? []) this.#onMessage(m); });
    sock.ev.on('messaging-history.set', ({ messages }) => { for (const m of messages ?? []) this.#onMessage(m, true); });
    return this.publicState();
  }

  #onMessage(m, fromHistory = false) {
    const chat = this.#chatOf(m.key);
    if (!chat || !m.message) return;
    const edit = editInfo(m.message);
    const text = edit ? edit.text : extractText(m.message);
    if (!text) return;
    const ts = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0) * 1000 || Date.now();
    const rec = { chat, id: edit?.editOf ?? m.key.id, fromMe: !!m.key.fromMe, text, ts, edit: !!edit };
    this.#log(rec);
    if (!fromHistory) this.emit('message', rec);
  }

  #log(rec) {
    fs.mkdirSync(this.dir, { recursive: true });
    fs.appendFileSync(this.logFile, `${JSON.stringify(rec)}\n`);
  }

  async #ready(timeoutMs = 30000) {
    if (this.state.status === 'open' && this.sock) return;
    if (!this.linked()) throw new Error('WhatsApp 还没关联：到 设置 → WhatsApp 扫码');
    await this.connect();
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.off('state', on); reject(new Error('WhatsApp 连不上（30 秒）')); }, timeoutMs);
      const on = (s) => {
        if (s.status === 'open') { clearTimeout(t); this.off('state', on); resolve(); }
        if (s.status === 'logged-out' || s.status === 'qr') { clearTimeout(t); this.off('state', on); reject(new Error('WhatsApp 关联失效了，到 设置 → WhatsApp 重新扫码')); }
      };
      this.on('state', on);
    });
  }

  // 发一条，然后等对方说完（quietMs 内没有新消息就算说完）
  async ask(to, text, { quietMs = 8000, signal } = {}) {
    const jid = toJid(to);
    if (!jid) throw new Error('没填 WhatsApp 号码');
    this.watch(jid);
    await this.#ready();
    const parts = new Map();
    let timer;
    const result = new Promise((resolve, reject) => {
      const finish = () => { cleanup(); resolve([...parts.values()].join('\n\n').trim()); };
      const onMsg = (rec) => {
        if (rec.chat !== jid || rec.fromMe) return;
        parts.set(rec.id, rec.text);
        clearTimeout(timer);
        timer = setTimeout(finish, quietMs);
      };
      const onAbort = () => { cleanup(); reject(signal.reason ?? new Error('已取消')); };
      const cleanup = () => {
        clearTimeout(timer);
        this.off('message', onMsg);
        signal?.removeEventListener('abort', onAbort);
      };
      this.on('message', onMsg);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    const sent = await this.sock.sendMessage(jid, { text });
    if (sent?.key?.remoteJid && sent.key.remoteJid !== jid) this.aliases.set(sent.key.remoteJid, jid);
    this.#log({ chat: jid, id: sent?.key?.id ?? null, fromMe: true, text, ts: Date.now() });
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

  async logout() {
    this.stopped = true;
    const sock = this.sock;
    this.sock = null;
    try { await sock?.logout(); } catch { /* 已断开 */ }
    try { sock?.end?.(undefined); } catch { /* ignore */ }
    fs.rmSync(this.authDir, { recursive: true, force: true });
    this.#set({ status: 'off', qr: null, qrText: null, me: null, error: null });
  }

  stop() {
    this.stopped = true;
    try { this.sock?.end?.(undefined); } catch { /* ignore */ }
    this.sock = null;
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

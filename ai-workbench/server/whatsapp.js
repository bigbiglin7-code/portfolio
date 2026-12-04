// WhatsApp「已关联设备」连接：工作台像 WhatsApp 电脑版一样登录你的账号，给 Muse 发消息、收回复。
//
// 注意：这是非官方方式（Baileys 库），违反 WhatsApp 的自动化条款，有封号风险（用户已知悉并接受）。
// 所以：只在你发消息时才发，一次一条；不群发、不自动回复别人。
//
// 登录信息存在 data/whatsapp/auth；只记录被设成 agent 的那几个聊天的内容（data/whatsapp/messages.jsonl）。
// 另外 data/whatsapp/chats.json 记最近有消息往来的聊天（名字 + 前 40 个字），只用来在设置里选 Muse 的对话。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';

const MAX_LOG = 2000;
const MAX_CHATS = 200;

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

// 代理：WHATSAPP_PROXY（填 off 表示不用代理），否则用系统的 HTTPS_PROXY / HTTP_PROXY
export function proxyUrl(env = process.env) {
  const v = String(env.WHATSAPP_PROXY ?? env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy ?? '').trim();
  return !v || v.toLowerCase() === 'off' ? null : v;
}

async function proxyAgent() {
  const url = proxyUrl();
  if (!url) return null;
  try {
    const { HttpsProxyAgent } = await import('https-proxy-agent');
    return new HttpsProxyAgent(url);
  } catch {
    throw new Error('没装代理组件：在工作台目录运行 npm install');
  }
}

// 从 web.whatsapp.com 读当前网页版的版本号（走代理；Node 自带的 fetch 不认代理环境变量）
function waWebVersion(agent) {
  return new Promise((resolve, reject) => {
    const req = https.get('https://web.whatsapp.com/sw.js', {
      agent: agent ?? undefined,
      headers: { 'sec-fetch-site': 'none', 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' },
      timeout: 10000,
    }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)); }
      let body = '';
      res.setEncoding('utf8').on('data', (d) => { body += d; }).on('end', () => {
        const m = body.match(/\\?"client_revision\\?":\s*(\d+)/);
        return m ? resolve([2, 3000, Number(m[1])]) : reject(new Error('没找到版本号'));
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// 排查用：设环境变量 WHATSAPP_DEBUG=1，组件的详细日志写进 data/whatsapp/debug.log
function fileLogger(file, bindings = {}) {
  const LEVELS = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'];
  const write = (level) => (obj, msg) => {
    const rec = { t: new Date().toISOString(), level, ...bindings, ...(typeof obj === 'object' ? obj : { msg: obj }), ...(msg ? { msg } : {}) };
    try { fs.appendFileSync(file, `${JSON.stringify(rec, (k, v) => (typeof v === 'bigint' ? String(v) : v)).slice(0, 4000)}\n`); } catch { /* 忽略 */ }
  };
  // WHATSAPP_DEBUG=trace 时连每条收发的外壳（xml 节点，内容是加密的）也记
  const trace = process.env.WHATSAPP_DEBUG === 'trace';
  const logger = { level: trace ? 'trace' : 'debug', child: (b) => fileLogger(file, { ...bindings, ...b }) };
  for (const l of LEVELS) logger[l] = l === 'trace' && !trace ? () => {} : write(l);
  return logger;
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
    this.chatsFile = path.join(this.dir, 'chats.json');
    this.chats = this.#loadChats(); // 最近有消息往来的聊天（只记名字和一句预览），用来在设置里选 Muse 的对话
    this.sock = null;
    this.stopped = false;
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
    if (ts && ts >= (prev.ts ?? 0)) {
      next.ts = ts;
      if (preview) next.preview = String(preview).replace(/\s+/g, ' ').slice(0, 40);
    }
    this.chats.set(jid, next);
    this.#saveChatsSoon();
  }

  recentChats(limit = 30) {
    const me = String(this.state.me ?? '').split(':')[0].split('@')[0];
    return [...this.chats.values()]
      .filter((c) => !me || !c.jid.startsWith(`${me}@`))
      .sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0))
      .slice(0, limit);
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
    this.#set({ status: 'connecting', qr: null, error: null });
    const agent = await proxyAgent();
    // 必须报 WhatsApp 网页版当前的版本号；组件自带的版本号一旧，手机扫码时就会提示「检查网络并重试」
    let version = await waWebVersion(agent).catch(() => null);
    if (!version) {
      try {
        version = (await Promise.race([
          B.fetchLatestWaWebVersion(),
          new Promise((_, no) => setTimeout(() => no(new Error('timeout')), 8000).unref()),
        ])).version;
      } catch { /* 用库自带的版本号 */ }
    }
    const sock = B.default({
      auth: state,
      logger: process.env.WHATSAPP_DEBUG ? fileLogger(path.join(this.dir, 'debug.log'), { version: version?.join('.'), proxy: !!agent }) : silentLogger,
      browser: B.Browsers?.windows?.('Desktop') ?? ['AI 工作台', 'Chrome', '1.0'],
      syncFullHistory: false,
      markOnlineOnConnect: false,
      ...(version ? { version } : {}),
      // 走代理（国内直连 WhatsApp 不通）
      ...(agent ? { agent, fetchAgent: agent } : {}),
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
    sock.ev.on('messaging-history.set', ({ messages, chats, contacts }) => {
      for (const c of [...(chats ?? []), ...(contacts ?? [])]) this.#noteContact(c);
      for (const m of messages ?? []) this.#onMessage(m, true);
    });
    for (const ev of ['chats.upsert', 'chats.update', 'contacts.upsert', 'contacts.update']) {
      sock.ev.on(ev, (list) => { for (const c of list ?? []) this.#noteContact(c); });
    }
    return this.publicState();
  }

  // 联系人 / 聊天的名字（只记已经出现在「最近的聊天」里的，或者带时间的聊天）
  #noteContact(c) {
    const jid = c?.id;
    if (!jid) return;
    const name = c.name || c.verifiedName || c.notify || c.verifiedBizName;
    const ts = Number(c.conversationTimestamp?.low ?? c.conversationTimestamp ?? 0) * 1000 || undefined;
    if (!this.chats.has(jid) && !ts) return;
    this.noteChat(jid, { name, ts });
  }

  #onMessage(m, fromHistory = false) {
    const ts = Number(m.messageTimestamp?.low ?? m.messageTimestamp ?? 0) * 1000 || Date.now();
    if (m.message) {
      this.noteChat(m.key?.remoteJid, {
        name: m.key?.fromMe ? undefined : (m.verifiedBizName || m.pushName),
        ts,
        preview: extractText(m.message),
      });
    }
    const chat = this.#chatOf(m.key);
    if (!chat || !m.message) return;
    const edit = editInfo(m.message);
    const text = edit ? edit.text : extractText(m.message);
    if (!text) return;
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

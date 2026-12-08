// AI 工作台服务端入口
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Store, ID_RE } from './store.js';
import { AgentRegistry } from './agents.js';
import { Orchestrator, httpError } from './orchestrator.js';
import { getAdapter, listAdapterTypes } from './adapters/index.js';
import { PRESETS } from './presets.js';
import { WhatsAppLink, setWhatsApp, toJid } from './whatsapp.js';
import { Uploads } from './attachments.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.WORKBENCH_DATA || path.join(ROOT, 'data');

// ---------- 实时推送（SSE） ----------
class EventHub {
  clients = new Set();
  add(res) {
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
    res.write('retry: 3000\n\n');
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }
  broadcast(obj) {
    const line = `data: ${JSON.stringify(obj)}\n\n`;
    for (const res of this.clients) res.write(line);
  }
}

export function createServer({ dataDir = DATA_DIR, whatsapp } = {}) {
  const store = new Store(dataDir);
  const config = store.loadConfig();
  const agents = new AgentRegistry(store);
  const events = new EventHub();
  const uploads = new Uploads(dataDir);
  const orch = new Orchestrator({ store, agents, events, uploads });
  const heartbeat = setInterval(() => { for (const r of events.clients) r.write(': ping\n\n'); }, 25000);
  heartbeat.unref();

  // WhatsApp 关联设备：只记录被设成 agent 的那几个聊天
  const wa = whatsapp ?? new WhatsAppLink(dataDir);
  setWhatsApp(wa);
  const watchWhatsApp = () => { for (const a of agents.all()) if (a.type === 'whatsapp') wa.watch(toJid(a.config.to)); };
  watchWhatsApp();
  wa.on?.('state', (state) => events.broadcast({ type: 'whatsapp', state }));
  // 没人在等的 WhatsApp 消息（晚到的回复、你在手机上发的）放进最近跟它聊的对话
  wa.on?.('stray', (m) => {
    const agent = agents.all().find((a) => a.type === 'whatsapp' && a.enabled && toJid(a.config.to) === m.chat);
    if (agent) orch.addIncoming(agent, m);
  });

  const broadcastAgents = () => { watchWhatsApp(); events.broadcast({ type: 'agents', agents: agents.publicList() }); };

  const historyAdapter = (id) => {
    const agent = agents.get(id);
    if (!agent) throw httpError(404, '没有这个 agent');
    const adapter = getAdapter(agent.type);
    if (!adapter?.listSessions) throw httpError(400, `「${agent.name}」这种接入类型没有原生历史`);
    return { agent, adapter };
  };
  const qs = (url, k) => String(url.searchParams.get(k) ?? '').slice(0, 500);

  // ---------- 路由 ----------
  const routes = [];
  const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern}$`), handler });

  route('GET', '/api/state', () => ({
    agents: agents.publicList(),
    adapterTypes: listAdapterTypes(),
    presets: PRESETS,
    conversations: orch.summaries(),
  }));

  route('GET', '/api/conversations/(\\w+)', ({ params }) => orch.get(params[0]));
  route('PATCH', '/api/conversations/(\\w+)', ({ params, body }) => { orch.rename(params[0], body.title); return { ok: true }; });
  route('DELETE', '/api/conversations/(\\w+)', ({ params }) => { orch.delete(params[0]); return { ok: true }; });

  route('POST', '/api/send', ({ body }) => orch.send(body));
  route('POST', '/api/conversations/(\\w+)/items/(\\w+)/retry', ({ params }) => { orch.retry(params[0], params[1]); return { ok: true }; });
  route('POST', '/api/conversations/(\\w+)/items/(\\w+)/adopt', ({ params }) => { orch.adopt(params[0], params[1]); return { ok: true }; });
  route('POST', '/api/conversations/(\\w+)/items/(\\w+)/cancel', ({ params }) => { orch.cancel(params[0], params[1]); return { ok: true }; });
  route('POST', '/api/conversations/(\\w+)/items/(\\w+)/note', ({ params, body }) => { orch.addNote(params[0], params[1], body.text); return { ok: true }; });
  route('POST', '/api/discussions', ({ body }) => orch.startDiscussion(body));

  route('POST', '/api/agents', ({ body }) => { const a = agents.save(body); broadcastAgents(); return agents.publicView(a); });
  route('DELETE', '/api/agents/([\\w-]+)', ({ params }) => { agents.remove(params[0]); broadcastAgents(); return { ok: true }; });
  route('POST', '/api/agents/reorder', ({ body }) => { agents.reorder(body.ids ?? []); broadcastAgents(); return { ok: true }; });
  route('POST', '/api/agents/test', async ({ body }) => {
    const draft = agents.resolveDraft(body);
    const r = await orch.call(draft, '', [{ role: 'user', content: '这是一条连接测试，请只回复：连接成功' }]);
    return { text: r.text.slice(0, 500), ms: r.ms, costUsd: r.costUsd };
  });
  route('POST', '/api/agents/models', async ({ body }) => {
    const draft = agents.resolveDraft({ ...body, name: body.name || 'x', config: { ...body.config, model: body.config?.model || 'x', baseUrl: body.config?.baseUrl || '' } });
    const adapter = getAdapter(draft.type);
    if (!adapter.listModels) throw httpError(400, '这种类型不支持拉取模型列表');
    return { models: await adapter.listModels({ config: draft.config, signal: AbortSignal.timeout(20000) }) };
  });

  route('POST', '/api/agents/choices', async ({ body }) => {
    const draft = agents.resolveDraft({ ...body, name: body.name || 'x' });
    const adapter = getAdapter(draft.type);
    if (!adapter.listChoices) throw httpError(400, '这种类型不支持读取可选项');
    return adapter.listChoices({ config: draft.config, signal: AbortSignal.timeout(180000) });
  });

  // 各 agent 自己软件里的历史（侧栏）
  route('GET', '/api/agents/([\\w-]+)/sessions', async ({ params }) => {
    const { agent, adapter } = historyAdapter(params[0]);
    const sessions = await adapter.listSessions({ config: agent.config, signal: AbortSignal.timeout(120000) });
    return { sessions: sessions.slice(0, 300) };
  });
  route('GET', '/api/agents/([\\w-]+)/session', async ({ params, url }) => {
    const { agent, adapter } = historyAdapter(params[0]);
    const sessionId = qs(url, 'sid');
    if (!sessionId) throw httpError(400, '缺少会话 id');
    const messages = await adapter.readSession({ config: agent.config, sessionId, cwd: qs(url, 'cwd'), signal: AbortSignal.timeout(120000) });
    return { messages: messages.slice(-400) };
  });
  route('POST', '/api/agents/([\\w-]+)/continue', async ({ params, body }) => {
    const { agent, adapter } = historyAdapter(params[0]);
    const sessionId = String(body.sessionId ?? '').slice(0, 200);
    if (!sessionId) throw httpError(400, '缺少会话 id');
    const cwd = String(body.cwd ?? '').slice(0, 500);
    let messages = [];
    if (adapter.readSession) {
      try {
        messages = await adapter.readSession({ config: agent.config, sessionId, cwd, signal: AbortSignal.timeout(120000) });
      } catch (e) {
        messages = [{ role: 'assistant', text: `（没能读出旧消息：${e.message}。接着聊不受影响。）` }];
      }
    }
    return orch.continueNative({ agent, sessionId, cwd, title: String(body.title ?? '').slice(0, 60), messages });
  });
  // 在电脑上开一个带 Remote Control 的窗口接着这个会话（之后在 Claude App 的 Code 标签里聊）
  route('POST', '/api/agents/([\\w-]+)/remote', async ({ params, body }) => {
    const agent = agents.get(params[0]);
    if (!agent) throw httpError(404, '没有这个 agent');
    const adapter = getAdapter(agent.type);
    if (!adapter?.openRemote) throw httpError(400, `「${agent.name}」不支持在 Claude App 里接着聊`);
    const sessionId = String(body.sessionId ?? '');
    if (!/^[\w-]{1,100}$/.test(sessionId)) throw httpError(400, '会话 id 不对');
    if (orch.isBusy(agent.id, sessionId)) throw httpError(400, `「${agent.name}」正在这个会话里回答，等它答完再打开`);
    return adapter.openRemote({
      config: agent.config, sessionId, cwd: String(body.cwd ?? '').slice(0, 500), title: String(body.title ?? '').slice(0, 60),
    });
  });

  route('GET', '/api/whatsapp', () => wa.publicState());
  route('GET', '/api/whatsapp/chats', () => ({ chats: wa.recentChats() }));
  route('POST', '/api/whatsapp/connect', () => wa.connect());
  route('POST', '/api/whatsapp/logout', async () => { await wa.logout(); return wa.publicState(); });

  route('GET', '/api/access', ({ req }) => ({ links: accessLinks(config.accessToken, req) }));

  // ---------- 请求处理 ----------
  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');

    // 访问控制：本机直接放行；其他设备（手机、Tailscale）要带一次 ?token=，之后靠 cookie
    if (!isLoopback(req)) {
      const q = url.searchParams.get('token');
      if (q && safeEqual(q, config.accessToken)) {
        res.writeHead(302, {
          'set-cookie': `wb_token=${config.accessToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=31536000`,
          location: url.pathname,
        });
        return res.end();
      }
      if (!safeEqual(cookie(req, 'wb_token') ?? '', config.accessToken)) {
        res.writeHead(401, { 'content-type': 'text/html; charset=utf-8' });
        return res.end('<meta name="viewport" content="width=device-width"><p style="font:16px sans-serif;padding:2em">需要访问链接。请在电脑上打开工作台 → 设置 → 手机访问，复制带 token 的链接。</p>');
      }
    }

    if (url.pathname === '/api/events') return events.add(res);

    // 上传附件：请求体就是文件内容，文件名放在 ?name=
    if (url.pathname === '/api/uploads' && req.method === 'POST') {
      if (req.headers['x-requested-with'] !== 'workbench') return sendJson(res, 403, { error: '请求来源不对' });
      try {
        return sendJson(res, 200, await uploads.save(req, url.searchParams.get('name'), req.headers['content-type']));
      } catch (e) {
        return sendJson(res, e.status ?? 500, { error: e.message });
      }
    }
    // 看附件：/api/files/<日期>/<文件>。图片、PDF、纯文本在浏览器里打开，其余下载（不让网页类文件在工作台的地址下运行）
    if (url.pathname.startsWith('/api/files/') && req.method === 'GET') {
      let f;
      try { f = uploads.get(decodeURIComponent(url.pathname.slice('/api/files/'.length))); } catch (e) { return sendJson(res, 404, { error: e.message }); }
      const inline = /^image\/(png|jpeg|gif|webp)$/.test(f.mime) || f.mime === 'application/pdf' || f.mime === 'text/plain';
      res.writeHead(200, {
        'content-type': inline ? f.mime : 'application/octet-stream',
        'content-length': f.size,
        'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
        'x-content-type-options': 'nosniff',
        'content-security-policy': 'sandbox',
        'cache-control': 'private, max-age=86400',
      });
      return fs.createReadStream(f.path).pipe(res);
    }

    if (url.pathname.startsWith('/api/')) {
      // 防跨站：写操作要求同源
      if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'workbench') {
        return sendJson(res, 403, { error: '请求来源不对' });
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) return sendJson(res, 404, { error: '没有这个接口' });
      const params = url.pathname.match(r.re).slice(1);
      if (params.some((p) => !ID_RE.test(p))) return sendJson(res, 400, { error: '非法参数' });
      try {
        const body = req.method === 'GET' ? {} : await readBody(req);
        const out = await r.handler({ req, params, body, url });
        return sendJson(res, 200, out ?? { ok: true });
      } catch (e) {
        return sendJson(res, e.status ?? (e instanceof SyntaxError ? 400 : 500), { error: e.message });
      }
    }

    return serveStatic(url.pathname, res);
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) sendJson(res, 500, { error: e.message });
    });
  });
  server.on('close', () => wa.stop?.());
  // 关联过就自动连上，好收 Muse 的回复
  if (!whatsapp && wa.linked()) wa.connect().catch((e) => console.warn(`WhatsApp 连接失败：${e.message}`));
  return { server, config, store, agents, orch, whatsapp: wa };
}

// ---------- 小工具 ----------

function isLoopback(req) {
  const a = req.socket.remoteAddress ?? '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function cookie(req, name) {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return m ? decodeURIComponent(m[1]) : null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 2 * 1024 * 1024) { reject(httpError(413, '内容太大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

function serveStatic(pathname, res) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const tailscale = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(a.address) || /tailscale/i.test(name);
      out.push({ address: a.address, label: tailscale ? 'Tailscale（外出时用）' : `局域网 ${name}` });
    }
  }
  return out.sort((a, b) => (b.label.startsWith('Tailscale') ? 1 : 0) - (a.label.startsWith('Tailscale') ? 1 : 0));
}

function accessLinks(token, req) {
  const port = req.socket.localPort;
  return lanAddresses().map((a) => ({ label: a.label, url: `http://${a.address}:${port}/?token=${token}` }));
}

// 直接运行时启动
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // 各家 API 的请求（fetch）默认不走代理：按 HTTPS_PROXY / NO_PROXY 环境变量走（Node 24+）
  if (typeof http.setGlobalProxyFromEnv === 'function') http.setGlobalProxyFromEnv();
  const { server, config } = createServer();
  server.listen(PORT, HOST, () => {
    console.log(`\nAI 工作台已启动：http://localhost:${PORT}`);
    const links = lanAddresses();
    if (links.length) {
      console.log('\n手机访问（第一次打开要用带 token 的链接）：');
      for (const l of links) console.log(`  ${l.label}: http://${l.address}:${PORT}/?token=${config.accessToken}`);
    }
    console.log('\n按 Ctrl+C 停止。\n');
  });
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.error(`端口 ${PORT} 被占用。可能工作台已经在运行了，或者设置环境变量 PORT 换一个端口。`);
    else console.error(e);
    process.exit(1);
  });
}

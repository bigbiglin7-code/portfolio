// 软件本体（原生会话）相关：ACP、原生历史、讨论走 API 并把结论写回、WhatsApp、历史文件读取。
// 全部用假程序和假连接，不联网不花钱。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createServer } from '../server/index.js';
import { pickPermission, normalizeCwd, withoutAppDataDir, pickChoices } from '../server/adapters/acp.js';
import { buildArgs, remoteArgs, mcpRule, parseMcpList, resolveMcp } from '../server/adapters/claude-code.js';
import { listDshSessions, readDshSession } from '../server/history/dsh-files.js';
import { toAnthropic } from '../server/adapters/anthropic.js';
import { toOpenAI } from '../server/adapters/openai.js';
import { listClaudeSessions, readClaudeSession, projectDir } from '../server/history/claude-files.js';
import { extractText, toJid, WhatsAppLink, proxyUrl, MUSE_JID } from '../server/whatsapp.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-native-'));
const FAKE_ACP = path.join(tmp, 'fake-acp.mjs');
process.env.FAKE_ACP_STORE = path.join(tmp, 'acp-store.json');

// 假的 ACP agent：会话存在一个 JSON 文件里（跨进程保留），支持 list / resume / load / close / 权限询问
fs.writeFileSync(FAKE_ACP, `
import fs from 'node:fs';
const store = process.env.FAKE_ACP_STORE;
const load = () => { try { return JSON.parse(fs.readFileSync(store, 'utf8')); } catch { return { next: 1, sessions: {} }; } };
const save = (db) => fs.writeFileSync(store, JSON.stringify(db));
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
const waiting = new Map();
let reqId = 1000;
let buf = '';
process.stdin.setEncoding('utf8').on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) handle(JSON.parse(l)); }
});
process.stdin.on('end', () => process.exit(0));
const CO = [
  { id: 'model', category: 'model', type: 'select', options: [{ group: 'acct', name: 'Acct', options: [{ value: 'm1', name: 'M1' }, { value: 'm2', name: 'M2' }] }] },
  { id: 'reasoning_effort', category: 'thought_level', type: 'select', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
];
async function handle(m) {
  if (!m.method) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m.result); } return; }
  const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
  const err = (code, message) => send({ jsonrpc: '2.0', id: m.id, error: { code, message } });
  const db = load();
  const p = m.params ?? {};
  switch (m.method) {
    case 'initialize': return ok({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {}, close: {} } }, authMethods: [] });
    case 'session/new': { const id = 'fake-' + (db.next++); db.sessions[id] = { cwd: p.cwd, title: null, msgs: [], opts: {} }; save(db); return ok({ sessionId: id, configOptions: CO }); }
    case 'session/resume': return db.sessions[p.sessionId] ? ok({ configOptions: CO }) : err(-32002, 'session not found');
    case 'session/load': {
      const s = db.sessions[p.sessionId];
      if (!s) return err(-32002, 'session not found');
      for (const x of s.msgs) update(p.sessionId, { sessionUpdate: x.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: x.text } });
      return ok({});
    }
    case 'session/list': return ok({ sessions: Object.entries(db.sessions).map(([id, s]) => ({ sessionId: id, cwd: s.cwd, title: s.title, updatedAt: new Date().toISOString() })) });
    case 'session/set_config_option': db.sessions[p.sessionId].opts[p.configId] = p.value; save(db); return ok({ configOptions: [] });
    case 'session/close': return ok({});
    case 'session/prompt': {
      const text = p.prompt.map((b) => b.text).join('');
      let perm = '';
      if (text.includes('写文件')) {
        const id = reqId++;
        const res = await new Promise((r) => {
          waiting.set(id, r);
          send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: p.sessionId, toolCall: { toolCallId: 't1', kind: 'edit', title: '写文件' }, options: [{ optionId: 'yes', name: '允许', kind: 'allow_once' }, { optionId: 'no', name: '拒绝', kind: 'reject_once' }] } });
        });
        perm = ' 权限:' + (res.outcome.optionId ?? res.outcome.outcome);
      }
      const db2 = load();
      const s = db2.sessions[p.sessionId];
      s.msgs.push({ role: 'user', text });
      s.title = s.title ?? text.slice(0, 10);
      const turn = s.msgs.filter((x) => x.role === 'user').length;
      const reply = 'ACP[' + p.sessionId + '#' + turn + ']' + perm + ' opts=' + JSON.stringify(s.opts) + ' 收到:' + text.slice(-12);
      s.msgs.push({ role: 'assistant', text: reply });
      save(db2);
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(0, 5) } });
      update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply.slice(5) } });
      return ok({ stopReason: 'end_turn' });
    }
    default: return err(-32601, 'not supported');
  }
}
`);

// 假的 WhatsApp 连接
class FakeWhatsApp extends EventEmitter {
  sent = [];
  log = [];
  linked() { return true; }
  publicState() { return { status: 'open', linked: true }; }
  watch() {}
  stop() {}
  async ask(to, text, opts) {
    this.sent.push(opts?.files?.length ? { to, text, files: opts.files.map((f) => f.name) } : { to, text });
    const reply = `Muse 收到：${text.slice(0, 10)}`;
    this.log.push({ role: 'user', text }, { role: 'assistant', text: reply });
    return reply;
  }
  history() { return this.log; }
}

let srv;
let base;
const fakeWa = new FakeWhatsApp();

async function api(method, url, body) {
  const res = await fetch(base + url, {
    method,
    headers: { 'content-type': 'application/json', 'x-requested-with': 'workbench' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

async function waitFor(fn, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 40));
  }
}

const conv = (id) => api('GET', `/api/conversations/${id}`);
const repliesDone = (n) => async (c) => {
  const rs = c.items.filter((i) => i.type === 'reply');
  return rs.length >= n && rs.every((r) => r.status !== 'pending');
};

let acpAgent;
let api1;

before(async () => {
  srv = createServer({ dataDir: path.join(tmp, 'data'), whatsapp: fakeWa });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  api1 = await api('POST', '/api/agents', { name: 'API甲', type: 'mock', discussOnly: true, config: { delayMs: 10 } });
  acpAgent = await api('POST', '/api/agents', {
    name: '假ACP', type: 'acp', discussVia: api1.id,
    config: { command: process.execPath, args: [FAKE_ACP], cwd: tmp, configOptions: ['model=["acct","flash"]'], permissions: 'readonly', historyFiles: 'acp', timeoutSec: 60 },
  });
});

after(() => {
  srv.server.closeAllConnections?.();
  srv.server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('ACP：同一个工作台对话接着同一个原生会话聊，会话选项每次都设', async () => {
  const s = await api('POST', '/api/send', { text: '你好', agentIds: [acpAgent.id] });
  let c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(1)(x)) && x; });
  const r1 = c.items.find((i) => i.type === 'reply');
  assert.equal(r1.status, 'done', r1.error);
  const sid = r1.text.match(/ACP\[(fake-\d+)#1\]/)?.[1];
  assert.ok(sid, r1.text);
  assert.match(r1.text, /opts=\{"model":"\[\\"acct\\",\\"flash\\"\]"\}/);
  assert.equal(c.sessions[acpAgent.id].id, sid);

  await api('POST', '/api/send', { convId: s.convId, text: '第二句', agentIds: [acpAgent.id] });
  c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(2)(x)) && x; });
  const r2 = c.items.filter((i) => i.type === 'reply')[1];
  assert.match(r2.text, new RegExp(`ACP\\[${sid}#2\\].*收到:第二句$`), '第二条接着同一个会话，而且只发了新消息');
});

test('ACP：只读权限会拒绝写文件', async () => {
  const s = await api('POST', '/api/send', { text: '帮我写文件', agentIds: [acpAgent.id] });
  const c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(1)(x)) && x; });
  assert.match(c.items.find((i) => i.type === 'reply').text, /权限:no/);
  assert.equal(pickPermission('all', { toolCall: { kind: 'execute' }, options: [{ optionId: 'a', kind: 'allow_once' }] }), 'a');
  assert.equal(pickPermission('readonly', { toolCall: { kind: 'read' }, options: [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }] }), 'a');
  assert.equal(pickPermission('none', { toolCall: { kind: 'read' }, options: [{ optionId: 'a', kind: 'allow_once' }] }), null);
  // 只读 + MCP：MCP 一般报成 other，同意；改、删、挪文件和跑命令照样拒绝
  const ar = [{ optionId: 'a', kind: 'allow_once' }, { optionId: 'r', kind: 'reject_once' }];
  assert.equal(pickPermission('mcp', { toolCall: { kind: 'other', title: 'wind-tools: search' }, options: ar }), 'a');
  assert.equal(pickPermission('mcp', { toolCall: { kind: 'read' }, options: ar }), 'a');
  for (const kind of ['edit', 'delete', 'move', 'execute']) assert.equal(pickPermission('mcp', { toolCall: { kind }, options: ar }), 'r', kind);
  assert.equal(pickPermission('readonly', { toolCall: { kind: 'other' }, options: ar }), 'r', '只读档不放行 MCP');
  // MCP 报成 execute 也认得出来；普通命令照样拒绝
  assert.equal(pickPermission('mcp', { toolCall: { kind: 'execute', title: 'mcp(ai-trio/team_status)' }, options: ar }), 'a');
  assert.equal(pickPermission('mcp', { toolCall: { kind: 'execute', title: 'x', rawInput: { ServerName: 'ai-trio', ToolName: 't' } }, options: ar }), 'a');
  assert.equal(pickPermission('mcp', { toolCall: { kind: 'execute', title: 'npm install mcp-x' }, options: ar }), 'r');
});

test('ACP：agy 返回的 URL 形式路径转回普通路径', () => {
  const want = process.platform === 'win32' ? 'd:\\个人\\x' : '/d:/个人/x';
  assert.equal(normalizeCwd('/d%3A/%E4%B8%AA%E4%BA%BA/x'), want);
  assert.equal(normalizeCwd('D:\\dsh-workspace'), 'D:\\dsh-workspace');
  assert.equal(normalizeCwd(undefined), '');
});

test('侧栏原生历史：列出、读内容、接着聊', async () => {
  const { sessions } = await api('GET', `/api/agents/${acpAgent.id}/sessions`);
  assert.ok(sessions.length >= 2);
  const target = sessions.find((x) => x.title === '你好');
  assert.ok(target, JSON.stringify(sessions));
  const { messages } = await api('GET', `/api/agents/${acpAgent.id}/session?sid=${target.id}&cwd=${encodeURIComponent(tmp)}`);
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);

  const r = await api('POST', `/api/agents/${acpAgent.id}/continue`, { sessionId: target.id, cwd: tmp, title: '旧会话' });
  let c = await conv(r.convId);
  assert.equal(c.items.filter((i) => i.imported).length, 4);
  assert.equal(c.sessions[acpAgent.id].id, target.id);
  // 同一个原生会话再点「接着聊」回到同一个工作台对话
  assert.equal((await api('POST', `/api/agents/${acpAgent.id}/continue`, { sessionId: target.id, cwd: tmp })).convId, r.convId);

  await api('POST', '/api/send', { convId: r.convId, text: '接着说', agentIds: [acpAgent.id] });
  c = await waitFor(async () => { const x = await conv(r.convId); return (await repliesDone(3)(x)) && x; });
  assert.match(c.items.at(-1).text, new RegExp(`ACP\\[${target.id}#3\\]`));
  // 导入的旧记录不能重试
  await assert.rejects(api('POST', `/api/conversations/${r.convId}/items/${c.items.find((i) => i.imported && i.type === 'reply').id}/retry`), /导入/);
});

test('讨论走 API 代答，结束后把结论写回软件本体的原生会话', async () => {
  const other = await api('POST', '/api/agents', { name: 'API乙', type: 'mock', config: { delayMs: 10 } });
  // 没设「讨论时改用」的软件本体不能直接参加讨论
  const bare = await api('POST', '/api/agents', { name: '裸ACP', type: 'acp', config: { command: process.execPath, args: [FAKE_ACP] } });
  await assert.rejects(api('POST', '/api/discussions', { task: 't', hostId: other.id, participantIds: [bare.id] }), /讨论要走 API/);

  const r = await api('POST', '/api/discussions', { task: '定个周计划', hostId: other.id, participantIds: [acpAgent.id], maxRounds: 3 });
  const d = await waitFor(async () => {
    const it = (await conv(r.convId)).items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it.memos?.length && it.memos.every((m) => m.status !== 'pending') && it;
  });
  assert.equal(d.status, 'done');
  assert.deepEqual(d.via, { [acpAgent.id]: api1.id });
  const critique = d.steps.find((s) => s.kind === 'critique');
  assert.equal(critique.agentId, acpAgent.id, '界面上显示原 agent');
  assert.equal(critique.via, api1.id, '实际由 API 代答');
  assert.match(critique.text, /结论/);
  // 只有软件本体收到结论，API 不用
  assert.deepEqual(d.memos.map((m) => [m.agentId, m.status]), [[acpAgent.id, 'done']]);
  const c = await conv(r.convId);
  const sid = c.sessions[acpAgent.id].id;
  const { messages } = await api('GET', `/api/agents/${acpAgent.id}/session?sid=${sid}&cwd=${encodeURIComponent(tmp)}`);
  assert.equal(messages.length, 2, '讨论各轮没进原生会话，只进了一条结论');
  assert.match(messages[0].text, /讨论结论[\s\S]*定个周计划[\s\S]*最终方案/);

  // 不勾「写回」就不发
  const r2 = await api('POST', '/api/discussions', { task: 'x', hostId: other.id, participantIds: [acpAgent.id], maxRounds: 1, writeBack: false });
  const d2 = await waitFor(async () => { const it = (await conv(r2.convId)).items.find((i) => i.id === r2.itemId); return it.status !== 'running' && it; });
  await new Promise((res) => setTimeout(res, 200));
  assert.deepEqual((await conv(r2.convId)).items.find((i) => i.id === d2.id).memos, []);
});

test('讨论「用它自己」：软件本体直接参加讨论，每一步一次性会话，结论再写回', async () => {
  const host = await api('POST', '/api/agents', { name: 'API丙', type: 'mock', config: { delayMs: 10 } });
  const self = await api('POST', '/api/agents', {
    name: '本体ACP', type: 'acp', discussVia: '_self',
    config: { command: process.execPath, args: [FAKE_ACP], cwd: tmp, permissions: 'readonly', historyFiles: 'acp', timeoutSec: 60 },
  });
  assert.equal(self.discussVia, '_self');
  const r = await api('POST', '/api/discussions', { task: '选个周末去处', hostId: host.id, participantIds: [self.id], maxRounds: 2 });
  const d = await waitFor(async () => {
    const it = (await conv(r.convId)).items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it.memos?.length && it.memos.every((m) => m.status !== 'pending') && it;
  });
  assert.equal(d.status, 'done', d.error);
  assert.deepEqual(d.via, {}, '没有代答');
  const critique = d.steps.find((s) => s.kind === 'critique');
  assert.equal(critique.agentId, self.id);
  assert.ok(!critique.via);
  assert.match(critique.text, /ACP\[fake-\d+#1\]/, '本体自己答，而且是新开的一次性会话');
  assert.deepEqual(d.memos.map((m) => [m.agentId, m.status]), [[self.id, 'done']]);
  const sid = (await conv(r.convId)).sessions[self.id].id;
  assert.notEqual(sid, critique.text.match(/ACP\[(fake-\d+)#/)[1], '结论写进对话自己的会话，不是讨论用的一次性会话');

  // WhatsApp 也能用本体讨论：每一步真的发一条，角色要求跟着一起发
  const wa = await api('POST', '/api/agents', { name: '本体WA', type: 'whatsapp', discussVia: '_self', config: { to: 'wa-self' } });
  const rw = await api('POST', '/api/discussions', { task: '挑一本书', hostId: host.id, participantIds: [wa.id], maxRounds: 1, writeBack: false });
  const dw = await waitFor(async () => { const it = (await conv(rw.convId)).items.find((i) => i.id === rw.itemId); return it.status !== 'running' && it; });
  assert.equal(dw.status, 'done', dw.error);
  const waSent = fakeWa.sent.filter((x) => x.to === 'wa-self');
  assert.equal(waSent.length, 1, '一轮只发一条');
  assert.match(waSent[0].text, /挑一本书/);
  assert.ok(waSent[0].text.length > 200, '带上了角色和格式要求');
  fakeWa.sent.length = 0;
  // 讨论改用的 API 没填 Key：开始前就说清楚，不要跑到一半报 fetch failed
  const noKey = await api('POST', '/api/agents', { name: '没Key的API', type: 'openai', discussOnly: true, config: { baseUrl: 'https://api.example.com/v1', model: 'x' } });
  const wa2 = await api('POST', '/api/agents', { name: '走API的WA', type: 'whatsapp', discussVia: noKey.id, config: { to: '1' } });
  await assert.rejects(api('POST', '/api/discussions', { task: 't', hostId: host.id, participantIds: [wa2.id] }), /还没填 API Key/);
  // 接 App 数据的 agent 可以：讨论的一次性调用去掉 --app-data-dir，不在 App 里留对话
  assert.deepEqual(withoutAppDataDir(['acp', '--app-data-dir', 'antigravity', '--x']), ['acp', '--x']);
  assert.deepEqual(withoutAppDataDir(['acp', '--app-data-dir=antigravity']), ['acp']);
  const app = await api('POST', '/api/agents', { name: '本体App', type: 'acp', discussVia: '_self', config: { command: process.execPath, args: [FAKE_ACP, '--app-data-dir', 'x'], cwd: tmp, timeoutSec: 60 } });
  const r2 = await api('POST', '/api/discussions', { task: 't', hostId: host.id, participantIds: [app.id], maxRounds: 1, writeBack: false });
  const d2 = await waitFor(async () => { const it = (await conv(r2.convId)).items.find((i) => i.id === r2.itemId); return it.status !== 'running' && it; });
  assert.equal(d2.status, 'done', d2.error);
});

test('ACP：选模型和推理强度；设置页能读出可选项', async () => {
  assert.deepEqual(pickChoices([{ category: 'model', options: [{ group: 'g', options: [{ value: 'a', name: 'A' }] }] }]), { model: [{ value: 'a', label: 'A' }], effort: [] });
  const ag = await api('POST', '/api/agents', {
    name: '选模型ACP', type: 'acp',
    config: { command: process.execPath, args: [FAKE_ACP], cwd: tmp, model: 'm2', effort: 'high', choices: { model: [{ value: 'm2', label: 'M2' }], bad: 'x' }, timeoutSec: 60 },
  });
  assert.deepEqual(ag.config.choices, { model: [{ value: 'm2', label: 'M2' }] });
  const s = await api('POST', '/api/send', { text: '你好', agentIds: [ag.id] });
  const c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(1)(x)) && x; });
  const r = c.items.find((i) => i.type === 'reply');
  assert.equal(r.status, 'done', r.error);
  assert.match(r.text, /opts=\{"model":"m2","reasoning_effort":"high"\}/);
  const ch = await api('POST', '/api/agents/choices', { ...ag, config: { ...ag.config } });
  assert.deepEqual(ch.model.map((o) => o.value), ['m1', 'm2']);
  assert.deepEqual(ch.effort, [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }]);
});

test('WhatsApp：只发用户写的那一条，回复进对话；侧栏能看到聊天', async () => {
  const muse = await api('POST', '/api/agents', { name: 'Muse测试', type: 'whatsapp', config: { to: '+86 138-0000-0000', quietSec: 1 } });
  const s = await api('POST', '/api/send', { text: '今天练什么', agentIds: [muse.id] });
  const c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(1)(x)) && x; });
  assert.equal(c.items.find((i) => i.type === 'reply').text, 'Muse 收到：今天练什么');
  assert.deepEqual(fakeWa.sent, [{ to: '+86 138-0000-0000', text: '今天练什么' }], '不带系统提示');
  const { sessions } = await api('GET', `/api/agents/${muse.id}/sessions`);
  assert.equal(sessions[0].id, 'chat');
  assert.equal(toJid('+86 138-0000-0000'), '8613800000000@s.whatsapp.net');
  assert.equal(extractText({ extendedTextMessage: { text: '你好' } }), '你好');
  assert.equal(extractText({ botInvokeMessage: { message: { conversation: '机器人' } } }), '机器人');

  // 工作台不等了之后 Muse 才发的正文：接在那条回答后面；同一条边写边改就整段替换
  const jid = toJid('+86 138-0000-0000');
  const late = (m) => fakeWa.emit('stray', { chat: jid, fromMe: false, ts: Date.now(), ...m });
  late({ id: 'L1', text: '查完了：第一' });
  late({ id: 'L1', text: '查完了：第一、第二' });
  let c2 = await conv(s.convId);
  assert.equal(c2.items.filter((i) => i.type === 'reply').length, 1);
  assert.equal(c2.items.find((i) => i.type === 'reply').text, 'Muse 收到：今天练什么\n\n查完了：第一、第二');
  // 你在手机上直接发的 → 新的一条（标「在手机上发的」），它的回复挂在下面
  late({ id: 'P1', fromMe: true, text: '不用温泉' });
  late({ id: 'P1', fromMe: true, text: '不用温泉' });
  late({ id: 'L2', text: '好，重新排' });
  c2 = await conv(s.convId);
  const phone = c2.items.filter((i) => i.type === 'user').at(-1);
  assert.equal(phone.text, '不用温泉');
  assert.equal(phone.fromPhone, true);
  assert.equal(c2.items.filter((i) => i.type === 'user').length, 2, '同一条只记一次');
  const r2 = c2.items.findLast((i) => i.type === 'reply');
  assert.equal(r2.parentId, phone.id);
  assert.equal(r2.text, '好，重新排');
  // 最近一次是讨论在用它：讨论步骤已经结束，晚到的不往聊天对话里塞
  srv.orch.waLast.set(muse.id, 'discussion');
  late({ id: 'L3', text: '讨论里晚到的' });
  assert.ok(!(await conv(s.convId)).items.some((i) => i.text?.includes('讨论里晚到的')));
  srv.orch.waLast.set(muse.id, 'chat');
});

test('附件：上传、下载、发给软件本体（给路径）和 API（转成内容块）', async () => {
  const up = async (name, body, type = 'text/plain') => {
    const res = await fetch(`${base}/api/uploads?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'x-requested-with': 'workbench', 'content-type': type }, body });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    return data;
  };
  const f = await up('../../说明 note.txt', '附件内容 hello');
  assert.match(f.id, /^\d{8}\/[0-9a-f]{8}-说明 note\.txt$/, '文件名去掉了路径');
  assert.equal(f.size, Buffer.byteLength('附件内容 hello'));
  // 没带自定义头不让传；空文件不收
  assert.equal((await fetch(`${base}/api/uploads?name=a.txt`, { method: 'POST', body: 'x' })).status, 403);
  await assert.rejects(up('empty.txt', ''), /空/);
  // 下载：文字文件原样；路径穿越不行
  const dl = await fetch(`${base}/api/files/${f.id.split('/').map(encodeURIComponent).join('/')}`);
  assert.equal(await dl.text(), '附件内容 hello');
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.equal((await fetch(`${base}/api/files/20261207/..%2F..%2Fagents.json`)).status, 404);
  await assert.rejects(api('POST', '/api/send', { text: 'x', agentIds: [acpAgent.id], files: ['../agents.json'] }), /附件不存在/);

  // 软件本体：消息里带本机路径（只发附件、不写字也行）
  const s = await api('POST', '/api/send', { text: '', agentIds: [acpAgent.id], files: [f.id] });
  const c = await waitFor(async () => { const x = await conv(s.convId); return (await repliesDone(1)(x)) && x; });
  const u = c.items.find((i) => i.type === 'user');
  assert.equal(u.files[0].name, '说明 note.txt');
  assert.equal(c.title, '说明 note.txt', '没写字时用文件名当标题');
  const r = c.items.find((i) => i.type === 'reply');
  assert.equal(r.status, 'done', r.error);
  assert.match(r.text, /note\.txt$/, '最后一段是附件路径');

  // API：图片变成 image 块，文字文件放进文字里
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const img = await up('pic.png', png, 'image/png');
  const files = [img.id, f.id].map((id) => srv.orch.uploads.get(id));
  const a = toAnthropic({ role: 'user', content: '看图', files });
  assert.equal(a.content[0].type, 'image');
  assert.equal(a.content[0].source.media_type, 'image/png');
  assert.match(a.content.at(-1).text, /看图[\s\S]*说明 note\.txt[\s\S]*附件内容 hello/);
  const o = toOpenAI({ role: 'user', content: '看图', files });
  assert.match(o.content.find((p) => p.type === 'image_url').image_url.url, /^data:image\/png;base64,/);
  assert.match(o.content[0].text, /附件内容 hello/);
  assert.deepEqual(toOpenAI({ role: 'user', content: 'hi' }), { role: 'user', content: 'hi' }, '没附件时原样');

  // 讨论也带附件：从并排对比升级时自动带上原消息的附件，再加讨论时新传的
  const host = await api('POST', '/api/agents', { name: '主持API', type: 'mock', config: { delayMs: 10 } });
  const self = await api('POST', '/api/agents', {
    name: '附件本体', type: 'acp', discussVia: '_self',
    config: { command: process.execPath, args: [FAKE_ACP], cwd: tmp, permissions: 'readonly', historyFiles: 'acp', timeoutSec: 60 },
  });
  const wa = await api('POST', '/api/agents', { name: '附件WA', type: 'whatsapp', discussVia: '_self', config: { to: 'wa-files' } });
  const systems = new Map();
  const origCall = srv.orch.call;
  srv.orch.call = function (agent, system, ...rest) { systems.set(agent.id, system); return origCall.call(this, agent, system, ...rest); };
  const g = await api('POST', '/api/send', { text: '看看这个', agentIds: [host.id], files: [f.id] });
  await waitFor(async () => repliesDone(1)(await conv(g.convId)));
  const rd = await api('POST', '/api/discussions', {
    convId: g.convId, task: '一起看附件', hostId: host.id, participantIds: [self.id, wa.id], maxRounds: 2, writeBack: false, fromGroupId: g.itemId, files: [img.id],
  });
  const d = await waitFor(async () => { const it = (await conv(rd.convId)).items.find((i) => i.id === rd.itemId); return it.status !== 'running' && it; });
  srv.orch.call = origCall;
  assert.equal(d.status, 'done', d.error);
  assert.deepEqual(d.files.map((x) => x.name), ['说明 note.txt', 'pic.png']);
  const crit = d.steps.find((s) => s.kind === 'critique' && s.agentId === self.id);
  assert.match(crit.text, /pic\.png/, '本体拿到附件路径');
  assert.match(systems.get(self.id), /skill、MCP/, '提示本体可以用自己的工具');
  assert.doesNotMatch(systems.get(host.id), /skill、MCP/, 'API 没有工具，不提示');
  const waSent = fakeWa.sent.filter((x) => x.to === 'wa-files');
  assert.ok(waSent.length >= 2, '两轮都问了 WhatsApp');
  assert.deepEqual(waSent[0].files, ['说明 note.txt', 'pic.png']);
  assert.ok(waSent.slice(1).every((x) => !x.files && /附件前面已经发过了/.test(x.text)), 'WhatsApp 的附件只发一次');
  fakeWa.sent.length = 0;
});

test('同一个软件本体会话不能同时写两条', async () => {
  const slow = await api('POST', '/api/agents', { name: '慢WA', type: 'whatsapp', config: { to: '1' } });
  const orig = fakeWa.ask;
  fakeWa.ask = (to, text) => new Promise((r) => setTimeout(() => r(`慢：${text}`), 400));
  try {
    const s = await api('POST', '/api/send', { text: 'a', agentIds: [slow.id] });
    await assert.rejects(api('POST', '/api/send', { convId: s.convId, text: 'b', agentIds: [slow.id] }), /上一条/);
    await waitFor(async () => repliesDone(1)(await conv(s.convId)));
  } finally {
    fakeWa.ask = orig;
  }
});

test('读 dsh 会话文件：标题、只取用户亲手发的话、多步回答合成一条', () => {
  const home = path.join(tmp, 'dshhome');
  const dir = path.join(home, 'sessions', '--D-work--', 'session-abc');
  fs.mkdirSync(dir, { recursive: true });
  const recs = [
    { type: 'session', version: 4, id: 'session-abc', createdAt: 1, cwd: 'D:\\work' },
    { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: '帮我查天气' }], source: { kind: 'user' }, role: 'user' } },
    { type: 'user/message', time: 2, data: { content: [{ type: 'text', text: '<system-reminder>…' }], source: { kind: 'time-context' }, role: 'user' } },
    { type: 'session/title', time: 3, data: { title: '查天气' } },
    { type: 'assistant/message', time: 4, data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: '想想' }, { type: 'tool-call', name: 'x' }] } } },
    { type: 'assistant/message', time: 5, data: { message: { role: 'assistant', content: [{ type: 'text', text: '晴' }] } } },
    { type: 'assistant/message', time: 6, data: { message: { role: 'assistant', content: [{ type: 'text', text: '25 度' }] } } },
  ];
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(recs.map((r) => JSON.stringify(r)).join('\n'))));
  const list = listDshSessions(home);
  assert.equal(list.length, 1);
  assert.equal(list[0].title, '查天气');
  assert.equal(list[0].cwd, 'D:\\work');
  assert.deepEqual(readDshSession(home, 'abc'), [
    { role: 'user', text: '帮我查天气', ts: 2 },
    { role: 'assistant', text: '晴\n\n25 度', ts: 5 },
  ]);
});

test('读 Claude Code 会话文件；日常参数带 --resume，Remote Control 窗口的参数', async () => {
  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claudehome');
  try {
    const cwd = path.join(tmp, '工作 区');
    const dir = projectDir(cwd);
    assert.ok(dir.endsWith(path.resolve(cwd).replace(/[^A-Za-z0-9]/g, '-')));
    fs.mkdirSync(dir, { recursive: true });
    const lines = [
      { type: 'user', message: { role: 'user', content: '总结一下' }, timestamp: '2026-12-01T00:00:00Z' },
      { type: 'assistant', message: { content: [{ type: 'text', text: '好的' }, { type: 'tool_use', name: 'Read' }] }, timestamp: '2026-12-01T00:00:01Z' },
      { type: 'user', message: { content: [{ type: 'tool_result', content: '文件内容' }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: '总结如下' }] } },
      { type: 'ai-title', aiTitle: '总结文件' },
    ];
    fs.writeFileSync(path.join(dir, 'aaaa-1111.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
    const list = listClaudeSessions(cwd);
    assert.equal(list[0].id, 'aaaa-1111');
    assert.equal(list[0].title, '总结文件');
    assert.deepEqual(readClaudeSession(cwd, 'aaaa-1111').map((m) => [m.role, m.text]), [['user', '总结一下'], ['assistant', '好的\n\n总结如下']]);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prev;
  }
  // -p 模式会忽略 --remote-control（实测），日常调用不带；Remote Control 走交互窗口
  const args = buildArgs({ tools: 'readonly', remoteControl: 'on', rcName: '工作台' }, 'sid-1');
  assert.deepEqual(args.slice(args.indexOf('--resume'), args.indexOf('--resume') + 2), ['--resume', 'sid-1']);
  assert.ok(!args.includes('--remote-control'));
  assert.ok(!args.includes('--no-session-persistence'), '日常对话要存盘，才能 --resume');
  assert.ok(buildArgs({ tools: 'readonly' }, undefined, true).includes('--no-session-persistence'), '讨论的一次性调用不存盘');
  const me = buildArgs({ tools: 'readonly', model: 'opus', effort: 'max' }, 'sid-1');
  assert.deepEqual(me.slice(me.indexOf('--model'), me.indexOf('--model') + 2), ['--model', 'opus']);
  assert.deepEqual(me.slice(me.indexOf('--effort'), me.indexOf('--effort') + 2), ['--effort', 'max']);
  assert.ok(remoteArgs({ effort: 'low' }, 's', 'n').includes('--effort'));
  assert.ok(!buildArgs({ tools: 'readonly' }, 's').includes('--effort'), '默认不传');
  const ra = remoteArgs({ tools: 'readonly' }, 'sid-1', '工作台：标题');
  assert.deepEqual(ra.slice(0, 4), ['--resume', 'sid-1', '--remote-control', '工作台：标题']);
  assert.ok(ra.includes('--disallowedTools') && ra.includes('--no-chrome'));
  assert.ok(!remoteArgs({ tools: 'default' }, 'x', 'n').includes('--disallowedTools'));
  // MCP：按服务器放行（mcp__* 通配不认），名字里的空格和点换成下划线
  assert.equal(mcpRule('claude.ai Microsoft 365'), 'mcp__claude_ai_Microsoft_365');
  const ma = buildArgs({ tools: 'readonly' }, 's', false, ['wind-tools', 'claude.ai Google Drive']);
  assert.equal(ma[ma.indexOf('--allowedTools') + 1], 'Read,Glob,Grep,WebSearch,WebFetch,mcp__wind-tools,mcp__claude_ai_Google_Drive');
  const md = buildArgs({ tools: 'default' }, 's', false, ['wind-tools']);
  assert.equal(md[md.indexOf('--allowedTools') + 1], 'mcp__wind-tools', '按自己的设置时也要放行 MCP（-p 不能弹窗问）');
  assert.ok(!buildArgs({ tools: 'default' }, 's').includes('--allowedTools'));
  // 全部放行：不问、不限制
  const all = buildArgs({ tools: 'all' }, 's', false, ['wind-tools']);
  assert.equal(all[all.indexOf('--permission-mode') + 1], 'bypassPermissions');
  assert.ok(!all.includes('--disallowedTools') && !all.includes('--allowedTools'));
  assert.ok(!remoteArgs({ tools: 'all' }, 's', 'n').includes('--no-chrome'));
  assert.ok(remoteArgs({ tools: 'readonly' }, 's', 'n', ['wind-tools']).join(' ').includes('mcp__wind-tools'));
  assert.deepEqual(parseMcpList('Checking MCP server health…\n\nclaude.ai Google Docs: https://x/mcp - ✔ Connected\nwind-tools: https://y/ (HTTP) - ✔ Connected\nbad line\n'), ['claude.ai Google Docs', 'wind-tools']);
  assert.deepEqual(await resolveMcp({ mcp: ['*', 'extra'] }, async () => ['a', 'extra']), ['extra', 'a']);
  assert.deepEqual(await resolveMcp({ mcp: [] }, async () => ['a']), []);
});

test('「在 Claude App 里接着聊」：只有 Claude Code 类型有，参数要校验', async () => {
  const cc = await api('POST', '/api/agents', { name: '假Claude', type: 'claude-code', config: { command: 'claude-not-installed-xyz' } });
  assert.equal(cc.remote, true);
  const off = await api('POST', '/api/agents', { name: '假Claude关', type: 'claude-code', config: { command: 'x', remoteControl: 'off' } });
  assert.equal(off.remote, false);
  assert.equal(acpAgent.remote, false);
  await assert.rejects(api('POST', `/api/agents/${acpAgent.id}/remote`, { sessionId: 'abc' }), /不支持/);
  await assert.rejects(api('POST', `/api/agents/${cc.id}/remote`, { sessionId: 'a b"&' }), /会话 id/);
  await assert.rejects(api('POST', `/api/agents/${off.id}/remote`, { sessionId: 'abc' }), process.platform === 'win32' ? /关掉/ : /Windows/);
  await api('DELETE', `/api/agents/${cc.id}`);
  await api('DELETE', `/api/agents/${off.id}`);
});

test('WhatsApp：最近的聊天（选 Muse 的对话用）和代理设置', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'wa-'));
  const wa = new WhatsAppLink(dir);
  wa.state.me = '85200000000:5@s.whatsapp.net';
  wa.noteChat('111@bot', { ts: 2000, preview: '你好，我是 Muse，有什么可以帮你' });
  wa.noteChat('111@bot', { name: '超级无敌苏大爹', ts: 1000, preview: '旧的一条' });
  wa.noteChat('222@s.whatsapp.net', { name: '朋友', ts: 3000, preview: 'hi' });
  wa.noteChat('333@g.us', { name: '群', ts: 4000 });
  wa.noteChat('85200000000@s.whatsapp.net', { ts: 5000, preview: '给自己' });
  const list = wa.recentChats();
  assert.deepEqual(list.map((c) => c.jid), ['222@s.whatsapp.net', '111@bot']);
  assert.equal(list[1].name, '超级无敌苏大爹');
  assert.equal(list[1].preview, '你好，我是 Muse，有什么可以帮你');
  assert.equal(toJid('111@bot'), '111@bot');
  assert.equal(proxyUrl({ HTTPS_PROXY: 'http://127.0.0.1:7897' }), 'http://127.0.0.1:7897');
  assert.equal(proxyUrl({ WHATSAPP_PROXY: 'off', HTTPS_PROXY: 'http://x' }), null);
  assert.equal(proxyUrl({}), null);
});

test('WhatsApp 桥接：Muse 边写边改的回复合成一条，发完等到最终稿就返回', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'wab-'));
  const wa = new WhatsAppLink(dir, { bridge: path.join(dir, 'missing.exe') });
  await assert.rejects(wa.connect(), /go build/);
  assert.equal(toJid('Muse'), MUSE_JID);

  await wa.handleBridgeEvent({ type: 'connected', me: '85200000000@s.whatsapp.net', lid: '205@lid' });
  assert.equal(wa.linked(), true);
  assert.equal(wa.publicState().status, 'open');

  // 假的桥接程序：收到 send 就回结果，然后 Muse 分三次写完
  const cmds = [];
  wa.proc = Object.assign(new EventEmitter(), {
    exitCode: null,
    kill() {},
    stdin: {
      write(line) {
        const c = JSON.parse(line);
        cmds.push(c);
        setImmediate(async () => {
          await wa.handleBridgeEvent({ type: 'result', req: c.req, ok: true, id: 'U1', ts: 1000 });
          const base = { type: 'message', chat: MUSE_JID, sender: MUSE_JID, fromMe: false, replyTo: 'U1' };
          await wa.handleBridgeEvent({ ...base, id: 'B1', ts: 2000, botEdit: 'first', message: { conversation: '你' } });
          await wa.handleBridgeEvent({ ...base, id: 'B2', ts: 2100, botEdit: 'inner', botEditTarget: 'B1', message: { conversation: '你好' } });
          await wa.handleBridgeEvent({ ...base, id: 'B3', ts: 2200, botEdit: 'last', botEditTarget: 'B1', message: { conversation: '你好呀' } });
          // 别的聊天不算
          await wa.handleBridgeEvent({ type: 'message', chat: '222@s.whatsapp.net', id: 'X', ts: 2300, pushName: '朋友', message: { extendedTextMessage: { text: '在吗' } } });
        });
      },
      end() { setImmediate(() => wa.proc?.emit('exit', 0)); },
    },
  });
  const strays = [];
  wa.on('stray', (m) => strays.push(m.text));
  const t0 = Date.now();
  const reply = await wa.ask('muse', '你好', { quietMs: 60000 });
  assert.deepEqual(strays, [], '有人在等的时候不算没人等');
  assert.equal(reply, '你好呀');
  assert.ok(Date.now() - t0 < 10000, '最终稿到了就不用等 quietMs');
  assert.deepEqual(cmds.map((c) => [c.cmd, c.to, c.text]), [['send', MUSE_JID, '你好']]);
  assert.deepEqual(wa.history('muse').map((m) => [m.role, m.text]), [['user', '你好'], ['assistant', '你好呀']]);
  assert.deepEqual(wa.recentChats().map((c) => [c.jid, c.name]), [['222@s.whatsapp.net', '朋友'], [MUSE_JID, 'Muse']]);

  // Muse 现在的回复格式：richResponseMessage.unifiedResponse.data 是 base64 JSON
  const unified = (text) => ({ richResponseMessage: { unifiedResponse: { data: Buffer.from(JSON.stringify({
    sections: [{ view_model: { __typename: 'GenAISingleLayoutViewModel', primitive: { __typename: 'GenAIMarkdownTextUXPrimitive', text } } }],
  })).toString('base64') } } });
  assert.equal(extractText(unified('**粗体**和正文')), '**粗体**和正文');
  assert.equal(extractText({ protocolMessage: { type: 'MESSAGE_EDIT', key: { ID: 'R1' }, editedMessage: unified('改过') } }), '改过');
  assert.equal(extractText({ protocolMessage: { type: 'AI_METADATA_OPERATION', aiMetadataOperation: { hatchMetadataSync: { data: 'eyJ4IjoxfQ==' } } } }), '');

  // 普通的「编辑消息」：替换原来那条
  await wa.handleBridgeEvent({ type: 'message', chat: MUSE_JID, id: 'E1', ts: 3000, message: { protocolMessage: { key: { ID: 'B1' }, editedMessage: { conversation: '你好！' } } } });
  assert.equal(wa.history('muse').at(-1).text, '你好！');
  assert.deepEqual(strays, ['你好！'], '没人在等时收到的交给工作台');

  await wa.handleBridgeEvent({ type: 'logged_out', reason: 'x' });
  assert.equal(wa.linked(), false);
  assert.equal(wa.publicState().status, 'logged-out');
  await wa.stop();
});

test('ACP 报错：带上具体原因；dsh 桌面版占着会话时说人话', async () => {
  const { acpErrorText } = await import('../server/acp-client.js');
  assert.match(acpErrorText({ code: -32603, message: 'Internal error', data: { details: 'session "s1" is already owned by an active write handle' } }), /桌面版占着/);
  assert.equal(acpErrorText({ code: -32603, message: 'Internal error', data: { details: 'disk full' } }), 'Internal error：disk full');
  assert.equal(acpErrorText({ code: -32602, message: 'Invalid params' }), 'Invalid params');
});

test('Antigravity App 的对话按项目分组；子 agent 对话不单独列', async () => {
  const { withProjects, appDataDirFromArgs } = await import('../server/history/agy-projects.js');
  const { DatabaseSync } = await import('node:sqlite');
  const g = fs.mkdtempSync(path.join(tmp, 'gemini-'));
  fs.mkdirSync(path.join(g, 'config', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(g, 'config', 'projects', 'p1.json'), JSON.stringify({ id: 'p1', name: '个人', projectResources: {} }));
  fs.mkdirSync(path.join(g, 'antigravity'));
  const db = new DatabaseSync(path.join(g, 'antigravity', 'conversation_summaries.db'));
  db.exec("create table conversation_summaries (conversation_id text, project_id text, parent_conversation_id text)");
  db.exec("insert into conversation_summaries values ('a','p1',''),('b','default-cli-project',''),('c','p1','a'),('d','','')");
  db.close();
  assert.equal(appDataDirFromArgs(['acp', '--app-data-dir', 'antigravity'], g), path.join(g, 'antigravity'));
  assert.equal(appDataDirFromArgs(['acp'], g), null);
  const list = await withProjects([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'x' }], ['acp', '--app-data-dir', 'antigravity'], g);
  assert.deepEqual(list.map((s) => [s.id, s.project]), [['a', '个人'], ['b', '命令行 / 工作台建的（CLI Project）'], ['d', '不在项目里'], ['x', undefined]]);
  // 不是 App 的数据目录：原样返回
  assert.deepEqual(await withProjects([{ id: 'a' }], ['acp'], g), [{ id: 'a' }]);
});

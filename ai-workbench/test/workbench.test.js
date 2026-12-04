// 端到端测试：用假 agent 和假命令行程序，不联网不花钱
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server/index.js';
import { parseVerdict } from '../server/prompts.js';
import { flatten } from '../server/adapters/cli.js';

let srv;
let base;
let dataDir;
const FAKE_CLI = path.join(os.tmpdir(), `wb-fake-cli-${process.pid}.mjs`);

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

async function waitFor(fn, ms = 8000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 30));
  }
}

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  // 假命令行 agent：读 stdin，输出 Claude Code 风格的 JSON
  fs.writeFileSync(FAKE_CLI, `
    let s=''; process.stdin.on('data',d=>s+=d).on('end',()=>{
      if (process.argv.includes('--fail')) { console.error('boom'); process.exit(3); }
      console.log(JSON.stringify({ type:'result', is_error:false, result:'CLI收到:'+s.slice(-20), total_cost_usd:0.0123 }));
    });`);
  srv = createServer({ dataDir });
  await new Promise((r) => srv.server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.server.address().port}`;
  for (const name of ['甲', '乙', '丙']) {
    await api('POST', '/api/agents', { name, type: 'mock', config: { delayMs: 20 } });
  }
});

after(() => {
  srv.server.closeAllConnections?.();
  srv.server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
  fs.rmSync(FAKE_CLI, { force: true });
});

test('首次启动：4 个软件本体 + 4 个讨论用 API，Key 不外泄', async () => {
  const st = await api('GET', '/api/state');
  const byId = Object.fromEntries(st.agents.map((a) => [a.id, a]));
  assert.equal(byId.claude.type, 'claude-code');
  assert.equal(byId.dsh.type, 'acp');
  assert.equal(byId.antigravity.type, 'acp');
  assert.equal(byId.muse.type, 'whatsapp');
  // Claude / dsh / Antigravity 讨论时用它自己（用户自己的登录 / 订阅）；Muse 走 WhatsApp 不行，改用的 API agent 存在，且不出现在发消息的勾选里
  for (const id of ['claude', 'dsh', 'antigravity']) assert.equal(byId[id].discussVia, '_self', id);
  for (const id of ['muse']) {
    const via = byId[byId[id].discussVia];
    assert.ok(via, `${id} 的讨论代答 ${byId[id].discussVia}`);
    assert.equal(via.discussOnly, true);
    assert.equal(via.native, false);
  }
  await api('POST', '/api/agents', { ...byId['deepseek-api'], config: { ...byId['deepseek-api'].config, apiKey: 'sk-secret-1234' } });
  const st2 = await api('GET', '/api/state');
  const ds = st2.agents.find((a) => a.id === 'deepseek-api');
  assert.equal(ds.config.apiKey, '••••1234');
  // 用掩码回传时保留原 Key
  await api('POST', '/api/agents', { ...ds, name: 'DeepSeek API 2' });
  assert.equal(srv.agents.get('deepseek-api').config.apiKey, 'sk-secret-1234');
  assert.equal(srv.agents.get('deepseek-api').name, 'DeepSeek API 2');
  assert.equal(srv.agents.get('deepseek-api').discussOnly, true);
});

test('写操作必须带自定义头（防跨站）', async () => {
  const res = await fetch(`${base}/api/send`, { method: 'POST', body: '{}' });
  assert.equal(res.status, 403);
});

test('单发和并排对比', async () => {
  const r = await api('POST', '/api/send', { text: '记录我的睡眠', agentIds: [srv.agents.all().find((a) => a.name === '甲').id] });
  const conv = await waitFor(async () => {
    const c = await api('GET', `/api/conversations/${r.convId}`);
    return c.items.some((i) => i.type === 'reply' && i.status === 'done') && c;
  });
  assert.equal(conv.items.filter((i) => i.type === 'reply').length, 1);

  const ids = srv.agents.all().filter((a) => a.type === 'mock').map((a) => a.id);
  await api('POST', '/api/send', { convId: r.convId, text: '训练计划', agentIds: ids });
  const conv2 = await waitFor(async () => {
    const c = await api('GET', `/api/conversations/${r.convId}`);
    const rs = c.items.filter((i) => i.type === 'reply');
    return rs.length === 4 && rs.every((x) => x.status === 'done') && c;
  });
  const group = conv2.items.filter((i) => i.type === 'reply').slice(1);
  await api('POST', `/api/conversations/${r.convId}/items/${group[1].id}/adopt`);
  const c3 = await api('GET', `/api/conversations/${r.convId}`);
  assert.deepEqual(c3.items.filter((i) => i.adopted).map((i) => i.id), [group[1].id]);
});

test('主持模式讨论：第 1 轮有意见 → 修改 → 第 2 轮全员同意', async () => {
  const [host, ...others] = srv.agents.all().filter((a) => a.type === 'mock').map((a) => a.id);
  const r = await api('POST', '/api/discussions', { task: '帮我做一份训练计划', hostId: host, participantIds: others, maxRounds: 3 });
  const d = await waitFor(async () => {
    const c = await api('GET', `/api/conversations/${r.convId}`);
    const it = c.items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it;
  });
  assert.equal(d.status, 'done');
  assert.equal(d.consensus, true);
  assert.deepEqual(d.steps.map((s) => s.kind), ['draft', 'critique', 'critique', 'revise', 'critique', 'critique']);
  assert.ok(d.final);
});

test('到轮数上限时主持人出最终版', async () => {
  const [host, ...others] = srv.agents.all().filter((a) => a.type === 'mock').map((a) => a.id);
  const r = await api('POST', '/api/discussions', { task: 'x', hostId: host, participantIds: others, maxRounds: 1 });
  const d = await waitFor(async () => {
    const it = (await api('GET', `/api/conversations/${r.convId}`)).items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it;
  });
  assert.equal(d.consensus, false);
  assert.equal(d.steps.at(-1).kind, 'final');
});

test('讨论可以插话和停止', async () => {
  const slow = await api('POST', '/api/agents', { name: '慢', type: 'mock', config: { delayMs: 3000 } });
  const other = srv.agents.all().find((a) => a.type === 'mock' && a.id !== slow.id).id;
  const r = await api('POST', '/api/discussions', { task: 'y', hostId: slow.id, participantIds: [other] });
  await api('POST', `/api/conversations/${r.convId}/items/${r.itemId}/note`, { text: '我膝盖不好' });
  await api('POST', `/api/conversations/${r.convId}/items/${r.itemId}/cancel`);
  const d = await waitFor(async () => {
    const it = (await api('GET', `/api/conversations/${r.convId}`)).items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it;
  });
  assert.equal(d.status, 'stopped');
  assert.equal(d.notes[0].text, '我膝盖不好');
  assert.equal(d.steps[0].status, 'cancelled');
});

test('从并排对比升级为讨论', async () => {
  const ids = srv.agents.all().filter((a) => a.type === 'mock' && a.config.delayMs < 100).map((a) => a.id);
  const s = await api('POST', '/api/send', { text: '一周食谱', agentIds: ids });
  await waitFor(async () => {
    const c = await api('GET', `/api/conversations/${s.convId}`);
    return c.items.filter((i) => i.type === 'reply' && i.status === 'done').length === ids.length;
  });
  const r = await api('POST', '/api/discussions', { convId: s.convId, task: '一周食谱', hostId: ids[0], participantIds: ids, fromGroupId: s.itemId });
  const d = await waitFor(async () => {
    const it = (await api('GET', `/api/conversations/${r.convId}`)).items.find((i) => i.id === r.itemId);
    return it.status !== 'running' && it;
  });
  assert.equal(d.status, 'done');
  assert.ok(!d.participants.includes(ids[0]), '主持人不在评审名单里');
});

test('命令行 agent：stdin 输入、JSON 输出、花费、失败信息', async () => {
  const ok = await api('POST', '/api/agents', {
    name: 'fakecli', type: 'cli',
    config: { command: process.execPath, args: [FAKE_CLI], promptVia: 'stdin', outputFormat: 'json', resultField: 'result', costField: 'total_cost_usd' },
  });
  const t = await api('POST', '/api/agents/test', ok);
  assert.match(t.text, /^CLI收到:/);
  assert.equal(t.costUsd, 0.0123);

  const bad = { ...ok, id: null, name: 'badcli', config: { ...ok.config, args: [FAKE_CLI, '--fail'] } };
  await assert.rejects(api('POST', '/api/agents/test', bad), /退出码 3：boom/);

  const missing = { ...ok, id: null, name: 'nocli', config: { ...ok.config, command: 'definitely-not-a-real-cmd-xyz' } };
  await assert.rejects(api('POST', '/api/agents/test', missing), /找不到命令/);
});

test('删除 agent 与对话', async () => {
  const a = await api('POST', '/api/agents', { name: 'tmp', type: 'mock', config: {} });
  await api('DELETE', `/api/agents/${a.id}`);
  assert.equal(srv.agents.get(a.id), undefined);
  const s = await api('POST', '/api/send', { text: 'bye', agentIds: [srv.agents.all().find((x) => x.type === 'mock').id] });
  await api('DELETE', `/api/conversations/${s.convId}`);
  await assert.rejects(api('GET', `/api/conversations/${s.convId}`), /对话不存在/);
});

test('结论解析与历史拼接', () => {
  assert.equal(parseVerdict('结论：同意\n不错'), 'agree');
  assert.equal(parseVerdict('**结论：有意见**\n- a'), 'object');
  assert.equal(parseVerdict('我觉得还行'), 'unknown');
  const p = flatten('sys', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }, { role: 'user', content: 'c' }]);
  assert.match(p, /\[之前的对话\][\s\S]*用户：a[\s\S]*你：b[\s\S]*\[现在的消息\]\nc$/);
  assert.equal(flatten('', [{ role: 'user', content: 'only' }]), 'only');
});

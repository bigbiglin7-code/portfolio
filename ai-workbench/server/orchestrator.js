// 调度：单发 / 并排对比 / 主持模式讨论
import { getAdapter } from './adapters/index.js';
import { newId } from './store.js';
import * as P from './prompts.js';

const HISTORY_LIMIT = 20; // 每个 agent 带上的历史消息条数
export const SELF_VIA = '_self'; // agent.discussVia 的特殊值：讨论时用软件本体自己（一次性会话）

export class Orchestrator {
  constructor({ store, agents, events, uploads }) {
    this.store = store;
    this.uploads = uploads; // 附件（server/attachments.js 的 Uploads）
    this.agents = agents;
    this.events = events;
    this.convs = new Map();
    this.running = new Map(); // itemId -> { ctrl, stopped }
    this.busy = new Set(); // `${convId}|${agentId}`：软件本体的同一个会话不能同时写两条
    this.waLast = new Map(); // WhatsApp agent 最近一次是被谁问的：'chat' 或 'discussion'
    for (const conv of store.loadConversations()) {
      if (markInterrupted(conv)) store.saveConversation(conv);
      this.convs.set(conv.id, conv);
    }
  }

  // ---------- 对话 ----------

  summaries() {
    return [...this.convs.values()]
      .map(summary)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id) {
    const conv = this.convs.get(id);
    if (!conv) throw httpError(404, '对话不存在');
    return conv;
  }

  #create(title) {
    const now = Date.now();
    const conv = { id: newId('c'), title: title.replace(/\s+/g, ' ').slice(0, 30) || '新对话', createdAt: now, updatedAt: now, items: [] };
    this.convs.set(conv.id, conv);
    return conv;
  }

  rename(id, title) {
    const conv = this.get(id);
    conv.title = String(title ?? '').trim().slice(0, 60) || conv.title;
    this.#persist(conv);
  }

  delete(id) {
    const conv = this.get(id);
    for (const item of conv.items) this.running.get(item.id)?.ctrl.abort();
    this.convs.delete(id);
    this.store.deleteConversation(id);
    this.events.broadcast({ type: 'conv-deleted', convId: id });
  }

  #persist(conv, item) {
    conv.updatedAt = Date.now();
    this.store.saveConversation(conv);
    this.events.broadcast({ type: 'conv', conv: summary(conv) });
    if (item) this.events.broadcast({ type: 'item', convId: conv.id, item });
  }

  #findItem(conv, itemId, type) {
    const item = conv.items.find((i) => i.id === itemId && (!type || i.type === type));
    if (!item) throw httpError(404, '找不到这条记录');
    return item;
  }

  #requireAgent(id) {
    const agent = this.agents.get(id);
    if (!agent) throw httpError(400, `agent「${id}」不存在`);
    if (!agent.enabled) throw httpError(400, `agent「${agent.name}」已停用`);
    return agent;
  }

  // ---------- 调用一个 agent ----------

  // session：软件本体的原生会话 { sessionId, cwd }，没有就新开
  async call(agent, system, messages, signal, session) {
    const adapter = getAdapter(agent.type);
    if (!adapter) throw new Error(`不认识的接入类型：${agent.type}`);
    const timeoutMs = (Number(agent.config.timeoutSec) || 300) * 1000;
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const t0 = Date.now();
    try {
      const r = await adapter.chat({ config: agent.config, system, messages, signal: sig, session });
      const costUsd = Number.isFinite(r.costUsd) ? r.costUsd : computeCost(agent.config, r.usage);
      return { text: r.text ?? '', usage: r.usage, costUsd, ms: Date.now() - t0, sessionId: r.sessionId };
    } catch (e) {
      if (sig.aborted && !signal?.aborted) throw new Error(`超时（${timeoutMs / 1000} 秒没有回应）`);
      if (signal?.aborted) throw new Error('已取消');
      if (e?.message === 'fetch failed') {
        const why = e.cause?.code || e.cause?.message || '';
        throw new Error(`连不上服务${why ? `（${why}）` : ''}。在国内要走代理：设置环境变量 HTTPS_PROXY（比如 http://127.0.0.1:7897）后重启工作台`);
      }
      throw e;
    }
  }

  // ---------- 单发 / 并排对比 ----------

  #resolveFiles(files) {
    return [...new Set(files ?? [])].map((id) => {
      if (!this.uploads) throw httpError(400, '不支持附件');
      try { return this.uploads.get(id); } catch (e) { throw httpError(400, e.message); }
    });
  }

  send({ convId, text, agentIds, files }) {
    text = String(text ?? '').trim();
    const attached = this.#resolveFiles(files);
    if (!text && !attached.length) throw httpError(400, '消息不能为空');
    const ids = [...new Set(agentIds ?? [])];
    if (!ids.length) throw httpError(400, '至少选一个 agent');
    const agents = ids.map((id) => this.#requireAgent(id));
    const conv = convId ? this.get(convId) : this.#create(text || attached.map((f) => f.name).join('、'));
    for (const a of agents) this.#checkFree(conv, a);

    const userItem = { id: newId('u'), type: 'user', text, targets: ids, ts: Date.now() };
    if (attached.length) userItem.files = attached;
    conv.items.push(userItem);
    this.#persist(conv, userItem);
    for (const agent of agents) this.#startReply(conv, userItem, agent);
    return { convId: conv.id, itemId: userItem.id };
  }

  retry(convId, itemId) {
    const conv = this.get(convId);
    const old = this.#findItem(conv, itemId, 'reply');
    if (old.status === 'pending') throw httpError(400, '还在回答中');
    if (old.imported) throw httpError(400, '这是从原软件导入的旧记录，不能重试');
    const userItem = this.#findItem(conv, old.parentId, 'user');
    const agent = this.#requireAgent(old.agentId);
    this.#checkFree(conv, agent);
    conv.items = conv.items.filter((i) => i.id !== old.id);
    this.events.broadcast({ type: 'item-removed', convId, itemId: old.id });
    this.#startReply(conv, userItem, agent);
  }

  adopt(convId, itemId) {
    const conv = this.get(convId);
    const item = this.#findItem(conv, itemId, 'reply');
    for (const r of conv.items) {
      if (r.type === 'reply' && r.parentId === item.parentId && r.adopted !== (r === item)) {
        r.adopted = r === item;
        this.#persist(conv, r);
      }
    }
  }

  cancel(convId, itemId) {
    this.get(convId);
    const run = this.running.get(itemId);
    if (!run) throw httpError(400, '没有在运行');
    run.stopped = true;
    run.ctrl.abort();
  }

  // 某个原生会话是否正有一条在回答（任何工作台对话里）
  isBusy(agentId, sessionId) {
    for (const key of this.busy) {
      const [convId, aId] = key.split('|');
      if (aId === agentId && this.convs.get(convId)?.sessions?.[agentId]?.id === sessionId) return true;
    }
    return false;
  }

  #isNative(agent) {
    return !!getAdapter(agent.type)?.native;
  }

  #checkFree(conv, agent) {
    if (this.#isNative(agent) && this.busy.has(`${conv.id}|${agent.id}`)) {
      throw httpError(400, `「${agent.name}」还在处理这个对话里的上一条，等它答完再发`);
    }
  }

  #sessionOf(conv, agentId) {
    const s = conv.sessions?.[agentId];
    return s ? { sessionId: s.id, cwd: s.cwd || undefined } : undefined;
  }

  #setSession(conv, agentId, sessionId) {
    if (!sessionId) return;
    const prev = conv.sessions?.[agentId];
    if (prev?.id === sessionId) return;
    conv.sessions = { ...conv.sessions, [agentId]: { id: sessionId, cwd: prev?.cwd ?? '' } };
  }

  // 软件本体：已有会话就只发这一条（它自己记得前面的话）；新会话把本对话里它看过的历史一起带上
  async #nativeTurn(conv, agent, text, signal, files) {
    const key = `${conv.id}|${agent.id}`;
    this.busy.add(key);
    try {
      const session = this.#sessionOf(conv, agent.id);
      const msg = files?.length ? { role: 'user', content: text, files } : { role: 'user', content: text };
      const messages = session ? [msg] : [...this.#historyFor(conv, agent.id, null), msg];
      // 软件本体有自己的人设；不塞工作台的系统提示（否则会出现在原软件里当第一条消息和标题）
      const r = await this.call(agent, P.nativeSystem(agent), messages, signal, session);
      this.#setSession(conv, agent.id, r.sessionId);
      return r;
    } finally {
      this.busy.delete(key);
    }
  }

  #startReply(conv, userItem, agent) {
    const item = { id: newId('r'), type: 'reply', parentId: userItem.id, agentId: agent.id, status: 'pending', ts: Date.now() };
    const native = this.#isNative(agent);
    const history = native ? null : this.#historyFor(conv, agent.id, userItem.id);
    conv.items.push(item);
    this.#persist(conv, item);

    const ctx = { ctrl: new AbortController(), stopped: false };
    this.running.set(item.id, ctx);
    if (agent.type === 'whatsapp') this.waLast.set(agent.id, 'chat');
    const job = native
      ? this.#nativeTurn(conv, agent, userItem.text, ctx.ctrl.signal, userItem.files)
      : this.call(agent, P.chatSystem(agent), [...history, userMsg(userItem)], ctx.ctrl.signal);
    job
      .then((r) => Object.assign(item, { status: 'done', text: r.text, usage: r.usage, costUsd: r.costUsd, ms: r.ms }))
      .catch((e) => Object.assign(item, { status: 'error', error: errMsg(e) }))
      .finally(() => {
        this.running.delete(item.id);
        if (this.convs.has(conv.id)) this.#persist(conv, item);
      });
  }

  // WhatsApp 里没人在等的消息（Muse 晚到的正文、你在手机上直接发的）：放进最近跟它聊的工作台对话。
  // 它的消息接在那一问的回答后面（同一条消息边写边改就整段替换）；你在手机上发的成一条新消息
  addIncoming(agent, m) {
    if (!m?.text || this.waLast.get(agent.id) === 'discussion') return;
    let conv = null;
    let ask = null;
    for (const c of this.convs.values()) {
      const u = c.items.findLast((i) => i.type === 'user' && i.targets?.includes(agent.id));
      if (u && (!ask || u.ts > ask.ts)) { conv = c; ask = u; }
    }
    if (!conv) return;
    if (m.fromMe) {
      let u = conv.items.find((i) => i.type === 'user' && i.waId === m.id);
      if (u) return;
      u = { id: newId('u'), type: 'user', text: m.text, targets: [agent.id], ts: m.ts || Date.now(), waId: m.id, fromPhone: true };
      conv.items.push(u);
      return this.#persist(conv, u);
    }
    let r = conv.items.find((i) => i.type === 'reply' && i.waParts?.some((p) => p.id === m.id))
      ?? conv.items.findLast((i) => i.type === 'reply' && i.parentId === ask.id && i.agentId === agent.id);
    if (r?.status === 'pending') return;
    if (!r) {
      r = { id: newId('r'), type: 'reply', parentId: ask.id, agentId: agent.id, status: 'done', text: '', ts: m.ts || Date.now() };
      conv.items.push(r);
    }
    if (!r.waParts) Object.assign(r, { waBase: r.status === 'done' ? r.text ?? '' : '', waParts: [] });
    const part = r.waParts.find((p) => p.id === m.id);
    if (part) part.text = m.text;
    else r.waParts.push({ id: m.id, text: m.text });
    // 之前等超时了、后来才回的：算回答成功
    if (r.status === 'error') { r.status = 'done'; delete r.error; }
    r.text = [r.waBase, ...r.waParts.map((p) => p.text)].filter(Boolean).join('\n\n');
    this.#persist(conv, r);
  }

  // ---------- 原生历史：接着聊 ----------

  // 把 agent 自己软件里的一个旧会话变成工作台对话：旧消息只读显示，之后发的消息接着这个会话
  continueNative({ agent, sessionId, cwd, title, messages }) {
    for (const c of this.convs.values()) {
      if (c.source?.agentId === agent.id && c.source?.sessionId === sessionId) return { convId: c.id };
    }
    const conv = this.#create(title || `${agent.name} 的旧会话`);
    conv.sessions = { [agent.id]: { id: sessionId, cwd: cwd || '' } };
    conv.source = { agentId: agent.id, sessionId };
    let user = null;
    let reply = null;
    for (const m of (messages ?? []).slice(-200)) {
      if (m.role === 'user') {
        user = { id: newId('u'), type: 'user', text: m.text, targets: [agent.id], ts: m.ts ?? conv.createdAt, imported: true };
        reply = null;
        conv.items.push(user);
      } else {
        if (!user) {
          user = { id: newId('u'), type: 'user', text: '（更早的对话没有导入）', targets: [agent.id], ts: m.ts ?? conv.createdAt, imported: true };
          conv.items.push(user);
        }
        if (reply) { reply.text += `\n\n${m.text}`; continue; }
        reply = { id: newId('r'), type: 'reply', parentId: user.id, agentId: agent.id, status: 'done', text: m.text, ts: m.ts ?? conv.createdAt, imported: true };
        conv.items.push(reply);
      }
    }
    this.#persist(conv);
    return { convId: conv.id };
  }

  // 某个 agent 在本对话里能看到的历史：发给它的消息 + 它的回答 + 讨论的最终方案
  #historyFor(conv, agentId, beforeItemId) {
    const msgs = [];
    for (const it of conv.items) {
      if (it.id === beforeItemId) break;
      if (it.type === 'user' && it.targets.includes(agentId)) {
        const r = conv.items.find((x) => x.type === 'reply' && x.parentId === it.id && x.agentId === agentId && x.status === 'done');
        if (r) msgs.push(userMsg(it), { role: 'assistant', content: r.text });
      } else if (it.type === 'discussion' && it.final) {
        msgs.push(
          { role: 'user', content: `（之前发起过一场多 AI 讨论）任务：${it.task}` },
          { role: 'assistant', content: `讨论得出的最终方案：\n${it.final}` },
        );
      }
    }
    return mergeSameRole(msgs.slice(-HISTORY_LIMIT));
  }

  // ---------- 讨论（主持模式） ----------

  // 讨论走 API：软件本体用它的「讨论时改用」agent 代答，不在软件里留会话
  #viaFor(agent) {
    // 「用本体讨论」：直接调软件本体（用它自己的登录 / 订阅），每一步开一个一次性会话
    if (agent.discussVia === SELF_VIA) {
      return agent;
    }
    if (agent.discussVia) {
      const v = this.agents.get(agent.discussVia);
      if (!v) throw httpError(400, `「${agent.name}」的「讨论时改用」指向的 agent 不存在了，到设置里重新选`);
      if (!v.enabled) throw httpError(400, `「${agent.name}」讨论时改用的「${v.name}」已停用`);
      if (this.#isNative(v)) throw httpError(400, `讨论要走 API：「${agent.name}」讨论时改用的「${v.name}」也是软件本体`);
      if (v.type === 'openai' && !v.config.apiKey && !/\/\/(localhost|127\.|\[::1\])/.test(v.config.baseUrl ?? '')) {
        throw httpError(400, `「${agent.name}」讨论时改用的「${v.name}」还没填 API Key。到 设置 → ${v.name} 填上，或者讨论时不选「${agent.name}」`);
      }
      return v;
    }
    if (this.#isNative(agent)) {
      throw httpError(400, `「${agent.name}」是软件本体，讨论要走 API。到 设置 → ${agent.name} → 「讨论时改用」选一个 API agent`);
    }
    return agent;
  }

  startDiscussion({ convId, task, mode, hostId, participantIds, maxRounds, fromGroupId, writeBack, files }) {
    task = String(task ?? '').trim();
    if (!task) throw httpError(400, '讨论任务不能为空');
    mode = mode ?? 'host';
    if (!MODES.includes(mode)) throw httpError(400, `不认识的讨论方式：${mode}`);
    const attached = this.#resolveFiles(files);
    const host = this.#requireAgent(hostId);
    const participants = [...new Set(participantIds ?? [])].filter((id) => id !== host.id);
    participants.forEach((id) => this.#requireAgent(id));
    if (!participants.length) throw httpError(400, '除了主持人，至少还要一个成员');
    const via = {};
    for (const a of [host, ...participants.map((id) => this.agents.get(id))]) {
      const v = this.#viaFor(a);
      if (v.id !== a.id) via[a.id] = v.id;
    }
    const conv = convId ? this.get(convId) : this.#create(task);
    // 从并排对比升级：原消息的附件也带进讨论
    if (fromGroupId) {
      for (const f of this.#findItem(conv, fromGroupId, 'user').files ?? []) {
        if (!attached.some((x) => x.id === f.id)) attached.unshift(f);
      }
    }

    const d = {
      id: newId('d'), type: 'discussion', mode, ts: Date.now(),
      task, hostId: host.id, participants, fromGroupId: fromGroupId ?? null,
      maxRounds: Math.min(5, Math.max(1, Number(maxRounds) || 3)),
      round: 0, status: 'running', steps: [], notes: [], final: null, consensus: null, costUsd: null,
      via, writeBack: writeBack !== false, memos: [],
    };
    if (attached.length) d.files = attached;
    conv.items.push(d);
    this.#persist(conv, d);
    const ctx = { ctrl: new AbortController(), stopped: false };
    this.running.set(d.id, ctx);
    this.#runDiscussion(conv, d, host, ctx);
    return { convId: conv.id, itemId: d.id };
  }

  addNote(convId, itemId, text) {
    const conv = this.get(convId);
    const d = this.#findItem(conv, itemId, 'discussion');
    text = String(text ?? '').trim();
    if (!text) throw httpError(400, '内容不能为空');
    if (d.status !== 'running') throw httpError(400, '讨论已经结束');
    d.notes.push({ text, ts: Date.now() });
    this.#persist(conv, d);
  }

  async #runDiscussion(conv, d, host, ctx) {
    const touch = () => { if (this.convs.has(conv.id)) this.#persist(conv, d); };
    const runStep = this.#stepRunner(d, ctx, touch);
    // 从并排对比升级：大家已有的回答
    const answers = d.fromGroupId
      ? conv.items
        .filter((i) => i.type === 'reply' && i.parentId === d.fromGroupId && i.status === 'done')
        .map((i) => ({ name: this.agents.get(i.agentId)?.name ?? i.agentId, text: i.text }))
      : [];
    const st = { draft: null }; // 当前最新的方案，停止或出错时拿它当结果
    try {
      if (d.mode === 'roundtable') {
        await this.#roundtable(d, host, ctx, runStep, answers);
      } else {
        st.draft = d.mode === 'split'
          ? await this.#splitDraft(d, host, ctx, runStep, answers)
          : (await runStep({ kind: 'draft', round: 0 }, host, P.hostSystem(host),
            answers.length ? P.draftFromAnswersPrompt(d.task, answers, d.notes) : P.draftPrompt(d.task, d.notes))).text;
        await this.#review(d, host, ctx, runStep, st);
      }
    } catch (e) {
      const final = st.draft ? stripChangeNotes(st.draft) : null;
      if (ctx.stopped) Object.assign(d, { status: 'stopped', final });
      else Object.assign(d, { status: 'error', error: errMsg(e), final });
    } finally {
      for (const s of d.steps) if (s.status === 'running') s.status = 'cancelled';
      this.running.delete(d.id);
      touch();
    }
    if (d.status === 'done' && d.final && d.writeBack) await this.#writeBack(conv, d, touch);
  }

  // 讨论里的一步：记一条 step，调用 agent（或代答的 API），结果写回 step
  #stepRunner(d, ctx, touch) {
    const filesSent = new Set(); // WhatsApp 记得聊天里发过的文件，每个只发一次
    return async (fields, agent, system, prompt) => {
      // 名字和角色设定用原 agent 的，实际调用它的 API 代答
      const runner = (d.via?.[agent.id] && this.agents.get(d.via[agent.id])) || agent;
      const s = { id: newId('s'), status: 'running', ts: Date.now(), agentId: agent.id, ...fields };
      if (runner !== agent) s.via = runner.id;
      d.steps.push(s);
      touch();
      try {
        // 本体自己参加讨论：每一步一次性会话（Claude Code 还不存盘）
        const self = runner === agent && this.#isNative(agent);
        if (runner.type === 'whatsapp') this.waLast.set(runner.id, 'discussion');
        const oneOff = self ? { oneOff: true } : undefined;
        // 本体能用自己的工具（读文件、skill、MCP）：提示里说一声，免得它只凭印象答
        if (self && runner.type !== 'whatsapp') system = [system, P.TOOLS_HINT].filter(Boolean).join('\n\n');
        const msg = { role: 'user', content: prompt };
        if (d.files?.length) {
          if (runner.type === 'whatsapp' && filesSent.has(runner.id)) msg.content += '\n\n（附件前面已经发过了）';
          else msg.files = d.files;
          if (runner.type === 'whatsapp') filesSent.add(runner.id);
        }
        const r = await this.call(runner, system, [msg], ctx.ctrl.signal, oneOff);
        Object.assign(s, { status: 'done', text: r.text, usage: r.usage, costUsd: r.costUsd, ms: r.ms });
        if (Number.isFinite(r.costUsd)) d.costUsd = (d.costUsd ?? 0) + r.costUsd;
        if (s.kind === 'critique' || (s.kind === 'speak' && s.round > 1)) s.verdict = P.parseVerdict(r.text);
        return s;
      } catch (e) {
        Object.assign(s, ctx.stopped ? { status: 'cancelled' } : { status: 'error', error: errMsg(e) });
        throw e;
      } finally {
        touch();
      }
    };
  }

  #members(d) {
    return d.participants.map((id) => this.agents.get(id)).filter((a) => a?.enabled);
  }

  // 主持 / 分工共用：成员评审 → 全员同意就结束，否则主持人修改；到轮数上限出最终版
  async #review(d, host, ctx, runStep, st) {
    let critiques = [];
    let consensus = false;
    for (let round = 1; round <= d.maxRounds && !ctx.stopped; round++) {
      d.round = round;
      const currentDraft = st.draft;
      const results = await Promise.all(this.#members(d).map((c) =>
        runStep({ kind: 'critique', round }, c, P.criticSystem(c, host), P.critiquePrompt(d.task, currentDraft, round, d.notes))
          .then((s) => ({ name: c.name, verdict: s.verdict, text: s.text }))
          .catch(() => null)));
      if (ctx.stopped) break;
      critiques = results.filter(Boolean);
      if (!critiques.length) throw new Error('这一轮所有成员的评审都失败了');
      if (critiques.every((c) => c.verdict === 'agree')) { consensus = true; break; }
      if (round === d.maxRounds) break;
      st.draft = (await runStep({ kind: 'revise', round }, host, P.hostSystem(host),
        P.revisePrompt(d.task, st.draft, critiques, round, d.notes))).text;
    }

    if (ctx.stopped) {
      Object.assign(d, { status: 'stopped', final: stripChangeNotes(st.draft) });
    } else if (consensus) {
      Object.assign(d, { status: 'done', consensus: true, final: stripChangeNotes(st.draft) });
    } else {
      const s = await runStep({ kind: 'final', round: d.round }, host, P.hostSystem(host),
        P.finalPrompt(d.task, st.draft, critiques, d.notes));
      Object.assign(d, { status: 'done', consensus: false, final: s.text });
    }
  }

  // 圆桌：主持人先说，成员按顺序轮流发言，每人都看得到前面所有发言；
  // 第 2 轮起每人先表态，一轮里全员同意就停；最后主持人总结出最终方案
  async #roundtable(d, host, ctx, runStep, answers) {
    const speeches = [];
    let consensus = false;
    for (let round = 1; round <= d.maxRounds && !ctx.stopped; round++) {
      d.round = round;
      const verdicts = [];
      for (const a of [host, ...this.#members(d)]) {
        if (ctx.stopped) break;
        const s = await runStep({ kind: 'speak', round }, a, P.roundtableSystem(a, host),
          P.speakPrompt(d.task, speeches, round, d.notes, round === 1 ? answers : []))
          .catch(() => null);
        if (!s) continue;
        speeches.push({ round, name: a.name, text: s.text });
        verdicts.push(s.verdict);
      }
      if (ctx.stopped) break;
      if (!verdicts.length) throw new Error('这一轮所有人的发言都失败了');
      if (round > 1 && verdicts.every((v) => v === 'agree')) { consensus = true; break; }
    }
    if (ctx.stopped) {
      d.status = 'stopped';
      return;
    }
    const s = await runStep({ kind: 'summary', round: d.round }, host, P.roundtableSystem(host, host),
      P.roundtableSummaryPrompt(d.task, speeches, d.notes, consensus));
    Object.assign(d, { status: 'done', consensus, final: s.text });
  }

  // 分工：主持人拆任务、按名字分给成员 → 各自同时写自己那部分 → 主持人合并成初稿
  async #splitDraft(d, host, ctx, runStep, answers) {
    const pool = [host, ...this.#members(d)];
    const members = pool.map((a) => ({ name: a.name, description: a.description, isHost: a.id === host.id }));
    const plan = (await runStep({ kind: 'plan', round: 0 }, host, P.hostSystem(host),
      P.planPrompt(d.task, members, d.notes, answers))).text;

    const byName = (name) => {
      const n = name.toLowerCase();
      return pool.find((a) => a.name.toLowerCase() === n) ?? pool.find((a) => n.includes(a.name.toLowerCase()) || a.name.toLowerCase().includes(n));
    };
    const assigned = new Map();
    for (const { name, part } of P.parsePlan(plan)) {
      const a = byName(name);
      if (a && !assigned.has(a.id)) assigned.set(a.id, { agent: a, part });
    }
    // 主持人没按格式写：每个成员各自按分工方案找自己那部分
    if (!assigned.size) {
      for (const a of pool.slice(1)) assigned.set(a.id, { agent: a, part: `分工方案里分给「${a.name}」的那部分` });
    }

    const parts = await Promise.all([...assigned.values()].map(({ agent, part }) =>
      runStep({ kind: 'part', round: 0, part }, agent,
        agent.id === host.id ? P.hostSystem(host) : P.memberSystem(agent, host),
        P.partPrompt(d.task, plan, part, d.notes))
        .then((s) => ({ name: agent.name, part, text: s.text }))
        .catch((e) => ({ name: agent.name, part, error: errMsg(e) }))));
    if (ctx.stopped) throw new Error('已停止');
    if (parts.every((p) => p.error)) throw new Error('所有部分都没写出来');

    return (await runStep({ kind: 'merge', round: 0 }, host, P.hostSystem(host),
      P.mergePrompt(d.task, plan, parts, d.notes))).text;
  }

  // 讨论结束：经日常通道给每个软件本体参与者发一条「任务 + 最终方案」，让它记住结论
  async #writeBack(conv, d, touch) {
    const targets = [d.hostId, ...d.participants]
      .map((id) => this.agents.get(id))
      .filter((a) => a?.enabled && this.#isNative(a));
    if (!targets.length) return;
    d.memos = targets.map((a) => ({ agentId: a.id, status: 'pending' }));
    touch();
    const prompt = P.memoPrompt(d.task, d.final);
    await Promise.all(targets.map(async (a, i) => {
      const m = d.memos[i];
      if (this.busy.has(`${conv.id}|${a.id}`)) {
        Object.assign(m, { status: 'skipped', error: '它正在回答这个对话里的别的消息，没发' });
        return touch();
      }
      if (a.type === 'whatsapp') this.waLast.set(a.id, 'discussion');
      try {
        const r = await this.#nativeTurn(conv, a, prompt);
        Object.assign(m, { status: 'done', text: r.text.slice(0, 200), costUsd: r.costUsd });
        if (Number.isFinite(r.costUsd)) d.costUsd = (d.costUsd ?? 0) + r.costUsd;
      } catch (e) {
        Object.assign(m, { status: 'error', error: errMsg(e) });
      }
      touch();
    }));
  }
}

// ---------- 工具函数 ----------

const MODES = ['host', 'roundtable', 'split'];

function summary(conv) {
  return {
    id: conv.id, title: conv.title, createdAt: conv.createdAt, updatedAt: conv.updatedAt,
    sourceAgent: conv.source?.agentId ?? null, sessions: conv.sessions ?? {},
  };
}

function markInterrupted(conv) {
  let changed = false;
  for (const it of conv.items) {
    if (it.type === 'reply' && it.status === 'pending') {
      Object.assign(it, { status: 'error', error: '工作台重启，这条回答被中断了' });
      changed = true;
    }
    if (it.type === 'discussion' && it.status === 'running') {
      it.status = 'interrupted';
      for (const s of it.steps) if (s.status === 'running') s.status = 'cancelled';
      changed = true;
    }
    for (const m of it.memos ?? []) {
      if (m.status === 'pending') { Object.assign(m, { status: 'error', error: '工作台重启，没发完' }); changed = true; }
    }
  }
  return changed;
}

// 工作台里的一条用户消息 → 发给 agent 的消息（带附件）
function userMsg(it) {
  return it.files?.length ? { role: 'user', content: it.text, files: it.files } : { role: 'user', content: it.text };
}

function mergeSameRole(msgs) {
  const out = [];
  for (const m of msgs) {
    const prev = out.at(-1);
    if (prev && prev.role === m.role) {
      prev.content += `\n\n${m.content}`;
      if (m.files?.length) prev.files = [...(prev.files ?? []), ...m.files];
    } else out.push({ ...m });
  }
  if (out[0]?.role === 'assistant') out.shift();
  return out;
}

function stripChangeNotes(text) {
  return text ? text.replace(/\n#{1,6}\s*本轮修改说明[\s\S]*$/, '').trim() : text;
}

export function computeCost(config, usage) {
  const pIn = config.priceIn;
  const pOut = config.priceOut;
  if (!usage || pIn === '' || pIn == null || pOut === '' || pOut == null) return undefined;
  return ((usage.input ?? 0) * Number(pIn) + (usage.output ?? 0) * Number(pOut)) / 1e6;
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function errMsg(e) {
  return String(e?.message ?? e).slice(0, 800);
}

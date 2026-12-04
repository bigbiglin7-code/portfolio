// 调度：单发 / 并排对比 / 主持模式讨论
import { getAdapter } from './adapters/index.js';
import { newId } from './store.js';
import * as P from './prompts.js';

const HISTORY_LIMIT = 20; // 每个 agent 带上的历史消息条数

export class Orchestrator {
  constructor({ store, agents, events }) {
    this.store = store;
    this.agents = agents;
    this.events = events;
    this.convs = new Map();
    this.running = new Map(); // itemId -> { ctrl, stopped }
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

  async call(agent, system, messages, signal) {
    const adapter = getAdapter(agent.type);
    if (!adapter) throw new Error(`不认识的接入类型：${agent.type}`);
    const timeoutMs = (Number(agent.config.timeoutSec) || 300) * 1000;
    const sig = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
    const t0 = Date.now();
    try {
      const r = await adapter.chat({ config: agent.config, system, messages, signal: sig });
      const costUsd = Number.isFinite(r.costUsd) ? r.costUsd : computeCost(agent.config, r.usage);
      return { text: r.text ?? '', usage: r.usage, costUsd, ms: Date.now() - t0 };
    } catch (e) {
      if (sig.aborted && !signal?.aborted) throw new Error(`超时（${timeoutMs / 1000} 秒没有回应）`);
      if (signal?.aborted) throw new Error('已取消');
      throw e;
    }
  }

  // ---------- 单发 / 并排对比 ----------

  send({ convId, text, agentIds }) {
    text = String(text ?? '').trim();
    if (!text) throw httpError(400, '消息不能为空');
    const ids = [...new Set(agentIds ?? [])];
    if (!ids.length) throw httpError(400, '至少选一个 agent');
    const agents = ids.map((id) => this.#requireAgent(id));
    const conv = convId ? this.get(convId) : this.#create(text);

    const userItem = { id: newId('u'), type: 'user', text, targets: ids, ts: Date.now() };
    conv.items.push(userItem);
    this.#persist(conv, userItem);
    for (const agent of agents) this.#startReply(conv, userItem, agent);
    return { convId: conv.id, itemId: userItem.id };
  }

  retry(convId, itemId) {
    const conv = this.get(convId);
    const old = this.#findItem(conv, itemId, 'reply');
    if (old.status === 'pending') throw httpError(400, '还在回答中');
    const userItem = this.#findItem(conv, old.parentId, 'user');
    const agent = this.#requireAgent(old.agentId);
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

  #startReply(conv, userItem, agent) {
    const item = { id: newId('r'), type: 'reply', parentId: userItem.id, agentId: agent.id, status: 'pending', ts: Date.now() };
    const history = this.#historyFor(conv, agent.id, userItem.id);
    conv.items.push(item);
    this.#persist(conv, item);

    const ctx = { ctrl: new AbortController(), stopped: false };
    this.running.set(item.id, ctx);
    this.call(agent, P.chatSystem(agent), [...history, { role: 'user', content: userItem.text }], ctx.ctrl.signal)
      .then((r) => Object.assign(item, { status: 'done', text: r.text, usage: r.usage, costUsd: r.costUsd, ms: r.ms }))
      .catch((e) => Object.assign(item, { status: 'error', error: errMsg(e) }))
      .finally(() => {
        this.running.delete(item.id);
        if (this.convs.has(conv.id)) this.#persist(conv, item);
      });
  }

  // 某个 agent 在本对话里能看到的历史：发给它的消息 + 它的回答 + 讨论的最终方案
  #historyFor(conv, agentId, beforeItemId) {
    const msgs = [];
    for (const it of conv.items) {
      if (it.id === beforeItemId) break;
      if (it.type === 'user' && it.targets.includes(agentId)) {
        const r = conv.items.find((x) => x.type === 'reply' && x.parentId === it.id && x.agentId === agentId && x.status === 'done');
        if (r) msgs.push({ role: 'user', content: it.text }, { role: 'assistant', content: r.text });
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

  startDiscussion({ convId, task, hostId, participantIds, maxRounds, fromGroupId }) {
    task = String(task ?? '').trim();
    if (!task) throw httpError(400, '讨论任务不能为空');
    const host = this.#requireAgent(hostId);
    const participants = [...new Set(participantIds ?? [])].filter((id) => id !== host.id);
    participants.forEach((id) => this.#requireAgent(id));
    if (!participants.length) throw httpError(400, '除了主持人，至少还要一个成员');
    const conv = convId ? this.get(convId) : this.#create(task);
    if (fromGroupId) this.#findItem(conv, fromGroupId, 'user');

    const d = {
      id: newId('d'), type: 'discussion', mode: 'host', ts: Date.now(),
      task, hostId: host.id, participants, fromGroupId: fromGroupId ?? null,
      maxRounds: Math.min(5, Math.max(1, Number(maxRounds) || 3)),
      round: 0, status: 'running', steps: [], notes: [], final: null, consensus: null, costUsd: null,
    };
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
    const signal = ctx.ctrl.signal;
    const touch = () => { if (this.convs.has(conv.id)) this.#persist(conv, d); };
    const runStep = async (fields, agent, system, prompt) => {
      const s = { id: newId('s'), status: 'running', ts: Date.now(), agentId: agent.id, ...fields };
      d.steps.push(s);
      touch();
      try {
        const r = await this.call(agent, system, [{ role: 'user', content: prompt }], signal);
        Object.assign(s, { status: 'done', text: r.text, usage: r.usage, costUsd: r.costUsd, ms: r.ms });
        if (Number.isFinite(r.costUsd)) d.costUsd = (d.costUsd ?? 0) + r.costUsd;
        if (s.kind === 'critique') s.verdict = P.parseVerdict(r.text);
        return s;
      } catch (e) {
        Object.assign(s, ctx.stopped ? { status: 'cancelled' } : { status: 'error', error: errMsg(e) });
        throw e;
      } finally {
        touch();
      }
    };

    let draft = null;
    try {
      // 第 0 轮：主持人出初稿（从并排对比升级时，综合大家已有的回答）
      const answers = d.fromGroupId
        ? conv.items
          .filter((i) => i.type === 'reply' && i.parentId === d.fromGroupId && i.status === 'done')
          .map((i) => ({ name: this.agents.get(i.agentId)?.name ?? i.agentId, text: i.text }))
        : [];
      const draftPrompt = answers.length
        ? P.draftFromAnswersPrompt(d.task, answers, d.notes)
        : P.draftPrompt(d.task, d.notes);
      draft = (await runStep({ kind: 'draft', round: 0 }, host, P.hostSystem(host), draftPrompt)).text;

      let critiques = [];
      let consensus = false;
      for (let round = 1; round <= d.maxRounds && !ctx.stopped; round++) {
        d.round = round;
        const critics = d.participants.map((id) => this.agents.get(id)).filter((a) => a?.enabled);
        const currentDraft = draft;
        const results = await Promise.all(critics.map((c) =>
          runStep({ kind: 'critique', round }, c, P.criticSystem(c, host), P.critiquePrompt(d.task, currentDraft, round, d.notes))
            .then((s) => ({ name: c.name, verdict: s.verdict, text: s.text }))
            .catch(() => null)));
        if (ctx.stopped) break;
        critiques = results.filter(Boolean);
        if (!critiques.length) throw new Error('这一轮所有成员的评审都失败了');
        if (critiques.every((c) => c.verdict === 'agree')) { consensus = true; break; }
        if (round === d.maxRounds) break;
        draft = (await runStep({ kind: 'revise', round }, host, P.hostSystem(host),
          P.revisePrompt(d.task, draft, critiques, round, d.notes))).text;
      }

      if (ctx.stopped) {
        Object.assign(d, { status: 'stopped', final: stripChangeNotes(draft) });
      } else if (consensus) {
        Object.assign(d, { status: 'done', consensus: true, final: stripChangeNotes(draft) });
      } else {
        const s = await runStep({ kind: 'final', round: d.round }, host, P.hostSystem(host),
          P.finalPrompt(d.task, draft, critiques, d.notes));
        Object.assign(d, { status: 'done', consensus: false, final: s.text });
      }
    } catch (e) {
      if (ctx.stopped) Object.assign(d, { status: 'stopped', final: draft ? stripChangeNotes(draft) : null });
      else Object.assign(d, { status: 'error', error: errMsg(e), final: draft ? stripChangeNotes(draft) : null });
    } finally {
      for (const s of d.steps) if (s.status === 'running') s.status = 'cancelled';
      this.running.delete(d.id);
      touch();
    }
  }
}

// ---------- 工具函数 ----------

function summary(conv) {
  return { id: conv.id, title: conv.title, createdAt: conv.createdAt, updatedAt: conv.updatedAt };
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
  }
  return changed;
}

function mergeSameRole(msgs) {
  const out = [];
  for (const m of msgs) {
    const prev = out.at(-1);
    if (prev && prev.role === m.role) prev.content += `\n\n${m.content}`;
    else out.push({ ...m });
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

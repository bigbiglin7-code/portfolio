// agent 名册：增删改、排序、隐藏 Key
import { getAdapter } from './adapters/index.js';
import { PRESETS, DEFAULT_AGENT_PRESETS } from './presets.js';
import { ID_RE } from './store.js';

export const MASK = '••••';

export class AgentRegistry {
  constructor(store) {
    this.store = store;
    let list = store.loadAgents();
    if (!Array.isArray(list)) {
      list = DEFAULT_AGENT_PRESETS.map((pid) => fromPreset(PRESETS.find((p) => p.id === pid)));
      store.saveAgents(list);
    }
    this.list = list;
  }

  all() {
    return this.list;
  }

  get(id) {
    return this.list.find((a) => a.id === id);
  }

  // 发给前端的版本：Key 只露最后 4 位
  publicView(agent) {
    const adapter = getAdapter(agent.type);
    const config = { ...agent.config };
    for (const f of adapter?.fields ?? []) {
      if (f.type === 'secret') config[f.key] = config[f.key] ? MASK + String(config[f.key]).slice(-4) : '';
    }
    return {
      discussVia: '', discussOnly: false, ...agent, config,
      native: !!adapter?.native,
      hasHistory: typeof adapter?.listSessions === 'function',
      // 能不能「在 Claude App 里接着聊」（Claude Code 的 Remote Control 窗口）
      remote: typeof adapter?.openRemote === 'function' && (adapter.remoteEnabled?.(agent.config) ?? true),
    };
  }

  publicList() {
    return this.list.map((a) => this.publicView(a));
  }

  // 把前端提交的草稿变成完整 agent（Key 没改时沿用旧值）。不保存。
  resolveDraft(input) {
    const adapter = getAdapter(input?.type);
    if (!adapter) throw new Error(`不认识的接入类型：${input?.type}`);
    const existing = input.id ? this.get(input.id) : null;
    const config = {};
    for (const f of adapter.fields) {
      let v = input.config?.[f.key];
      if (f.type === 'secret' && typeof v === 'string' && v.startsWith(MASK)) v = existing?.config?.[f.key] ?? '';
      config[f.key] = normalize(f, v);
      if (f.required && (config[f.key] === '' || config[f.key] == null)) throw new Error(`「${f.label}」不能为空`);
    }
    const name = String(input.name ?? '').trim();
    if (!name) throw new Error('名字不能为空');
    return {
      id: existing?.id ?? input.id ?? null,
      name,
      type: input.type,
      enabled: input.enabled !== false,
      color: /^#[0-9a-f]{3,8}$/i.test(input.color ?? '') ? input.color : '#888888',
      description: String(input.description ?? '').trim(),
      persona: String(input.persona ?? '').trim(),
      // 讨论时改用哪个 agent（软件本体讨论要走 API，不在软件里留会话）
      discussVia: ID_RE.test(input.discussVia ?? '') ? input.discussVia : '',
      // 只在讨论中使用：不出现在发消息的勾选里
      discussOnly: input.discussOnly === true,
      config,
    };
  }

  save(input) {
    const agent = this.resolveDraft(input);
    const idx = agent.id ? this.list.findIndex((a) => a.id === agent.id) : -1;
    if (idx >= 0) {
      this.list[idx] = agent;
    } else {
      agent.id = this.#uniqueId(agent.name);
      this.list.push(agent);
    }
    this.store.saveAgents(this.list);
    return agent;
  }

  remove(id) {
    const before = this.list.length;
    this.list = this.list.filter((a) => a.id !== id);
    if (this.list.length === before) throw new Error('没有这个 agent');
    this.store.saveAgents(this.list);
  }

  reorder(ids) {
    const rank = new Map(ids.map((id, i) => [id, i]));
    this.list.sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
    this.store.saveAgents(this.list);
  }

  #uniqueId(name) {
    let base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'agent';
    base = base.slice(0, 40);
    let id = base;
    for (let i = 2; this.get(id) || !ID_RE.test(id); i++) id = `${base}-${i}`;
    return id;
  }
}

export function fromPreset(preset) {
  const adapter = getAdapter(preset.type);
  const config = {};
  for (const f of adapter.fields) config[f.key] = normalize(f, preset.config?.[f.key] ?? f.default);
  const id = preset.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || preset.id;
  return {
    id, name: preset.name, type: preset.type, enabled: true, color: preset.color,
    description: preset.description ?? '', persona: '',
    discussVia: preset.discussVia ?? '', discussOnly: preset.discussOnly === true, config,
  };
}

function normalize(field, v) {
  switch (field.type) {
    case 'number': {
      if (v === '' || v == null) return field.default ?? '';
      const n = Number(v);
      return Number.isFinite(n) ? n : (field.default ?? '');
    }
    case 'lines':
      if (Array.isArray(v)) return v.map(String).filter((s) => s.trim() !== '');
      return String(v ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    case 'choices': {
      // 设置页读到的可选项：{ model: [{ value, label }], effort: [...] }
      const out = {};
      for (const [k, list] of Object.entries(v && typeof v === 'object' ? v : {})) {
        if (!Array.isArray(list)) continue;
        out[k] = list.filter((o) => o && o.value != null).slice(0, 200).map((o) => ({ value: String(o.value), label: String(o.label ?? o.value) }));
      }
      return out;
    }
    case 'select': {
      const ok = field.options.some((o) => o.value === v);
      return ok ? v : (field.default ?? field.options[0].value);
    }
    default:
      return v == null ? (field.default ?? '') : String(v).trim();
  }
}

// AI 工作台前端（原生 JS，无需构建）
(function () {
  'use strict';

  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const md = (s) => window.renderMarkdown(s);

  async function api(method, url, body) {
    const res = await fetch(url, {
      method,
      headers: { 'content-type': 'application/json', 'x-requested-with': 'workbench' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  const S = {
    agents: [],
    types: [],
    presets: [],
    convs: [],
    conv: null,
    loadingConvId: null,
    pending: [],
    selected: new Set(JSON.parse(localStorage.getItem('wb.selected') || '[]')),
    open: new Set(), // 展开的讨论步骤
    editing: null, // 设置页正在编辑的 agent 草稿
    side: 'convs', // 侧栏：工作台对话 / 各 agent 的历史
    nativeAgent: localStorage.getItem('wb.nativeAgent') || '',
    nativeSessions: [],
    preview: null, // 正在预览的原生会话 { agentId, session, messages }
    wa: null, // WhatsApp 连接状态
  };

  const agentById = (id) => S.agents.find((a) => a.id === id);
  const agentName = (id) => agentById(id)?.name ?? id;
  const agentColor = (id) => agentById(id)?.color ?? '#999';
  const enabledAgents = () => S.agents.filter((a) => a.enabled);
  // 发消息时可勾的：不包括「只在讨论中使用」的 API agent
  const chatAgents = () => enabledAgents().filter((a) => !a.discussOnly);

  function toast(msg, ms = 3200) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => t.classList.remove('show'), ms);
  }

  function fmtCost(usd) {
    if (usd == null || !Number.isFinite(usd)) return '';
    if (usd === 0) return '$0';
    return usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(3)}`;
  }

  function fmtMeta(x) {
    const parts = [];
    const c = fmtCost(x.costUsd);
    if (c) parts.push(c);
    else if (x.usage && (x.usage.input || x.usage.output)) parts.push(`${x.usage.input ?? '?'}→${x.usage.output ?? '?'} token`);
    if (x.ms) parts.push(`${(x.ms / 1000).toFixed(1)} 秒`);
    return parts.join(' · ');
  }

  function fmtTime(ts) {
    const d = new Date(ts);
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return d.toTimeString().slice(0, 5);
    return `${d.getMonth() + 1}/${d.getDate()}`;
  }

  // ================= 启动 =================

  async function init() {
    const st = await api('GET', '/api/state');
    Object.assign(S, { agents: st.agents, types: st.adapterTypes, presets: st.presets, convs: st.conversations });
    pruneSelected();
    if (!S.selected.size && chatAgents()[0]) S.selected.add(chatAgents()[0].id);
    renderChips();
    renderConvList();
    const hashId = location.hash.slice(1);
    if (hashId && S.convs.some((c) => c.id === hashId)) await openConv(hashId);
    else renderConv();
    connectEvents();
    bindUi();
  }

  function connectEvents() {
    const es = new EventSource('/api/events');
    let wasDown = false;
    es.onopen = async () => {
      $('#conn').className = 'conn ok';
      if (wasDown) {
        wasDown = false;
        const st = await api('GET', '/api/state').catch(() => null);
        if (st) { S.agents = st.agents; S.convs = st.conversations; renderChips(); renderConvList(); }
        if (S.conv) openConv(S.conv.id, { keepScroll: true });
      }
    };
    es.onerror = () => { wasDown = true; $('#conn').className = 'conn bad'; };
    es.onmessage = (e) => handleEvent(JSON.parse(e.data));
  }

  function handleEvent(ev) {
    if (ev.convId && S.loadingConvId === ev.convId) { S.pending.push(ev); return; }
    switch (ev.type) {
      case 'conv': {
        const i = S.convs.findIndex((c) => c.id === ev.conv.id);
        if (i >= 0) S.convs[i] = ev.conv; else S.convs.unshift(ev.conv);
        S.convs.sort((a, b) => b.updatedAt - a.updatedAt);
        renderConvList();
        if (S.conv?.id === ev.conv.id) {
          S.conv.title = ev.conv.title;
          S.conv.sessions = ev.conv.sessions;
          $('#conv-title').textContent = ev.conv.title;
          renderRemoteButtons();
        }
        break;
      }
      case 'conv-deleted':
        S.convs = S.convs.filter((c) => c.id !== ev.convId);
        renderConvList();
        if (S.conv?.id === ev.convId) newConv();
        break;
      case 'item':
        if (S.conv?.id === ev.convId) upsertItem(ev.item);
        break;
      case 'item-removed':
        if (S.conv?.id === ev.convId) {
          const it = S.conv.items.find((x) => x.id === ev.itemId);
          S.conv.items = S.conv.items.filter((x) => x.id !== ev.itemId);
          document.getElementById(`i-${ev.itemId}`)?.remove();
          if (it?.parentId) updateGroupActions(it.parentId);
        }
        break;
      case 'agents':
        S.agents = ev.agents;
        pruneSelected();
        renderChips();
        if (S.side === 'native') renderNativeAgents();
        if ($('#dlg-settings').open) renderAgentList();
        break;
      case 'whatsapp':
        S.wa = ev.state;
        renderWhatsApp();
        break;
    }
  }

  function pruneSelected() {
    for (const id of [...S.selected]) if (!chatAgents().some((a) => a.id === id)) S.selected.delete(id);
  }

  // ================= 对话列表 =================

  function renderConvList() {
    const nav = $('#conv-list');
    if (!S.convs.length) { nav.innerHTML = '<p class="muted pad">还没有对话</p>'; return; }
    nav.innerHTML = S.convs.map((c) => `
      <div class="conv-item ${S.conv?.id === c.id ? 'active' : ''}" data-id="${c.id}">
        <span class="conv-title">${c.sourceAgent ? `<span class="dot" style="--c:${agentColor(c.sourceAgent)}" title="接着 ${esc(agentName(c.sourceAgent))} 的旧会话"></span>` : ''}${esc(c.title)}</span>
        <span class="conv-time">${fmtTime(c.updatedAt)}</span>
        <button class="conv-del" data-del="${c.id}" title="删除" aria-label="删除对话">✕</button>
      </div>`).join('');
  }

  async function openConv(id, { keepScroll } = {}) {
    S.loadingConvId = id;
    S.pending = [];
    try {
      const conv = await api('GET', `/api/conversations/${id}`);
      S.conv = conv;
      S.preview = null;
      history.replaceState(null, '', `#${id}`);
      renderConv(keepScroll);
      renderConvList();
    } catch (e) {
      toast(e.message);
    } finally {
      S.loadingConvId = null;
      const pend = S.pending;
      S.pending = [];
      pend.forEach(handleEvent);
    }
    document.body.classList.remove('side-open');
  }

  function newConv() {
    S.conv = null;
    S.preview = null;
    history.replaceState(null, '', location.pathname);
    renderConv();
    renderConvList();
    document.body.classList.remove('side-open');
    $('#input').focus();
  }

  // ================= 各 agent 的历史（原生会话） =================

  function showSide(which) {
    S.side = which;
    $$('.side-tab').forEach((t) => t.classList.toggle('active', t.dataset.side === which));
    $('#conv-list').hidden = which !== 'convs';
    $('#native-pane').hidden = which !== 'native';
    if (which === 'native') { renderNativeAgents(); loadNativeSessions(); }
  }

  function historyAgents() {
    return S.agents.filter((a) => a.hasHistory && a.enabled);
  }

  function renderNativeAgents() {
    const list = historyAgents();
    if (!list.some((a) => a.id === S.nativeAgent)) S.nativeAgent = list[0]?.id ?? '';
    $('#native-agent').innerHTML = list.length
      ? list.map((a) => `<option value="${a.id}" ${a.id === S.nativeAgent ? 'selected' : ''}>${esc(a.name)}</option>`).join('')
      : '<option value="">没有能读历史的 agent</option>';
  }

  async function loadNativeSessions() {
    const box = $('#native-list');
    const id = S.nativeAgent;
    if (!id) { box.innerHTML = '<p class="muted pad">软件本体类 agent（Claude Code、ACP、WhatsApp）才有自己的历史</p>'; return; }
    localStorage.setItem('wb.nativeAgent', id);
    box.innerHTML = '<p class="muted pad">读取中…（要启动一下 agent，可能要几秒）</p>';
    try {
      const r = await api('GET', `/api/agents/${id}/sessions`);
      if (S.nativeAgent !== id) return;
      S.nativeSessions = r.sessions;
      renderNativeSessions();
    } catch (e) {
      box.innerHTML = `<p class="error pad">${esc(e.message)}</p>`;
    }
  }

  function renderNativeSessions() {
    const box = $('#native-list');
    if (!S.nativeSessions.length) { box.innerHTML = '<p class="muted pad">还没有会话</p>'; return; }
    const row = (s, i) => `
      <div class="conv-item native ${S.preview?.session.id === s.id ? 'active' : ''}" data-i="${i}">
        <span class="conv-title">${esc(s.title || '（无标题）')}${s.cwd ? `<small>${esc(s.cwd)}</small>` : ''}</span>
        <span class="conv-time">${s.updatedAt ? fmtTime(s.updatedAt) : ''}</span>
      </div>`;
    // Antigravity App 的对话按项目分组（组按最近一次更新排）
    if (S.nativeSessions.some((s) => s.project)) {
      const groups = new Map();
      S.nativeSessions.forEach((s, i) => {
        const k = s.project || '不在项目里';
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(row(s, i));
      });
      box.innerHTML = [...groups].map(([name, rows]) => `<div class="native-group">${esc(name)}</div>${rows.join('')}`).join('');
      return;
    }
    box.innerHTML = S.nativeSessions.map(row).join('');
  }

  async function openPreview(session) {
    const agentId = S.nativeAgent;
    S.conv = null;
    S.preview = { agentId, session, messages: null };
    history.replaceState(null, '', location.pathname);
    renderConv();
    renderConvList();
    renderNativeSessions();
    document.body.classList.remove('side-open');
    try {
      const r = await api('GET', `/api/agents/${agentId}/session?sid=${encodeURIComponent(session.id)}&cwd=${encodeURIComponent(session.cwd ?? '')}`);
      if (S.preview?.session.id !== session.id) return;
      S.preview.messages = r.messages;
    } catch (e) {
      if (S.preview?.session.id !== session.id) return;
      S.preview.error = e.message;
    }
    renderConv();
  }

  async function continuePreview() {
    const p = S.preview;
    if (!p) return;
    $('#btn-continue').disabled = true;
    try {
      const r = await api('POST', `/api/agents/${p.agentId}/continue`, { sessionId: p.session.id, cwd: p.session.cwd ?? '', title: p.session.title });
      S.selected = new Set([p.agentId]);
      renderChips();
      showSide('convs');
      await openConv(r.convId);
      $('#input').focus();
    } catch (e) {
      toast(e.message);
      $('#btn-continue').disabled = false;
    }
  }

  function renderPreview(box) {
    const p = S.preview;
    $('#conv-title').textContent = p.session.title || '（无标题）';
    $('#empty').hidden = true;
    const head = `
      <div class="group preview-head">
        <div class="banner">
          <span class="dot" style="--c:${agentColor(p.agentId)}"></span>
          这是 <b>${esc(agentName(p.agentId))}</b> 自己软件里的会话（只读预览）${p.session.cwd ? `<small>${esc(p.session.cwd)}</small>` : ''}
          <button id="btn-continue" class="btn small primary">接着聊</button>
          ${agentById(p.agentId)?.remote ? '<button id="btn-remote" class="btn small">在 Claude App 里接着聊</button>' : ''}
        </div>
      </div>`;
    let body;
    if (p.error) body = `<div class="group"><div class="error">读不出内容：${esc(p.error)}<br>仍然可以点「接着聊」。</div></div>`;
    else if (!p.messages) body = '<div class="group"><div class="thinking"><span></span><span></span><span></span> 读取中…</div></div>';
    else if (!p.messages.length) body = '<div class="group"><p class="muted">没有可显示的消息</p></div>';
    else {
      body = p.messages.map((m) => (m.role === 'user'
        ? `<div class="group"><div class="user-msg"><div class="bubble">${esc(m.text).replace(/\n/g, '<br>')}</div></div></div>`
        : `<div class="group"><article class="reply done"><header><span class="dot" style="--c:${agentColor(p.agentId)}"></span><b>${esc(agentName(p.agentId))}</b></header><div class="md">${md(m.text)}</div></article></div>`)).join('');
    }
    box.insertAdjacentHTML('beforeend', head + body);
    $('#btn-continue').onclick = continuePreview;
    const rb = $('#btn-remote');
    if (rb) rb.onclick = () => openRemote(p.agentId, { id: p.session.id, cwd: p.session.cwd }, p.session.title);
  }

  // Claude Code：在电脑上开一个带 Remote Control 的窗口，会话出现在 Claude App 的 Code 标签
  async function openRemote(agentId, session, title) {
    try {
      const r = await api('POST', `/api/agents/${agentId}/remote`, { sessionId: session.id, cwd: session.cwd ?? '', title });
      toast(r.already
        ? '这个会话已经在电脑上的窗口里打开着，去 Claude App 的 Code 标签找它'
        : `已在电脑上打开窗口。到 Claude App 的 Code 标签找「${r.name}」。窗口开着时工作台不会往这个会话里发；聊完关掉窗口即可`, 9000);
    } catch (e) {
      toast(e.message);
    }
  }

  function renderRemoteButtons() {
    const box = $('#remote-btns');
    const sessions = (!S.preview && S.conv?.sessions) || {};
    const list = Object.entries(sessions).filter(([id]) => agentById(id)?.remote);
    box.innerHTML = list.map(([id]) => `<button class="btn small ghost" data-remote="${esc(id)}" title="在电脑上打开带 Remote Control 的 Claude Code 窗口">在 Claude App 里接着聊${list.length > 1 ? `（${esc(agentName(id))}）` : ''}</button>`).join('');
    $$('[data-remote]', box).forEach((b) => {
      b.onclick = () => openRemote(b.dataset.remote, sessions[b.dataset.remote], S.conv?.title);
    });
  }

  // ================= 消息区 =================

  function renderConv(keepScroll) {
    const box = $('#messages');
    const prevScroll = box.scrollTop;
    $$('.group, .discussion', box).forEach((n) => n.remove());
    $('#composer').hidden = !!S.preview;
    renderRemoteButtons();
    if (S.preview) { renderPreview(box); box.scrollTop = keepScroll ? prevScroll : box.scrollHeight; return; }
    $('#conv-title').textContent = S.conv?.title ?? '新对话';
    $('#empty').hidden = !!S.conv?.items.length;
    for (const it of S.conv?.items ?? []) placeItem(it);
    for (const it of S.conv?.items ?? []) if (it.type === 'user') updateGroupActions(it.id);
    box.scrollTop = keepScroll ? prevScroll : box.scrollHeight;
  }

  function upsertItem(item) {
    const box = $('#messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 160;
    const i = S.conv.items.findIndex((x) => x.id === item.id);
    if (i >= 0) S.conv.items[i] = item; else S.conv.items.push(item);
    $('#empty').hidden = true;
    placeItem(item);
    if (item.type === 'reply') updateGroupActions(item.parentId);
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function placeItem(item) {
    const existing = document.getElementById(`i-${item.id}`);
    if (item.type === 'user') {
      if (existing) return;
      const g = document.createElement('div');
      g.className = 'group';
      g.id = `g-${item.id}`;
      g.innerHTML = `
        <div class="user-msg" id="i-${item.id}">
          ${item.files?.length ? `<div class="user-files">${item.files.map(fileLink).join('')}</div>` : ''}
          ${item.text ? `<div class="bubble">${esc(item.text).replace(/\n/g, '<br>')}</div>` : ''}
          <div class="targets">${item.fromPhone ? '📱 在手机上发的 ' : ''}→ ${item.targets.map((t) => `<span class="dot" style="--c:${agentColor(t)}"></span>${esc(agentName(t))}`).join('　')}</div>
        </div>
        <div class="replies" id="rs-${item.id}"></div>
        <div class="group-actions" id="ga-${item.id}"></div>`;
      $('#messages').appendChild(g);
      return;
    }
    const el = document.createElement('div');
    el.innerHTML = item.type === 'reply' ? replyHtml(item) : discussionHtml(item);
    const node = el.firstElementChild;
    if (existing) {
      const note = $('.note-input', existing);
      const noteVal = note?.value;
      const hadFocus = note && document.activeElement === note;
      existing.replaceWith(node);
      if (note) {
        const n2 = $('.note-input', node);
        if (n2) { n2.value = noteVal; if (hadFocus) n2.focus(); }
      }
    } else if (item.type === 'reply') {
      const rs = document.getElementById(`rs-${item.parentId}`);
      if (rs) rs.appendChild(node);
    } else {
      $('#messages').appendChild(node);
    }
    if (item.type === 'reply') {
      const rs = document.getElementById(`rs-${item.parentId}`);
      if (rs) rs.dataset.n = rs.children.length;
    }
  }

  function siblings(parentId) {
    return S.conv.items.filter((x) => x.type === 'reply' && x.parentId === parentId);
  }

  function replyHtml(r) {
    const multi = siblings(r.parentId).length > 1;
    let body;
    if (r.status === 'pending') body = '<div class="thinking"><span></span><span></span><span></span> 思考中…</div>';
    else if (r.status === 'error') body = `<div class="error">出错了：${esc(r.error)}</div>`;
    else body = `<div class="md">${md(r.text)}</div>`;
    const btns = [];
    if (r.status === 'pending') btns.push(`<button class="btn tiny" data-act="cancel" data-id="${r.id}">停止</button>`);
    if (r.status === 'done') btns.push(`<button class="btn tiny" data-act="copy" data-id="${r.id}">复制</button>`);
    if (r.status === 'done' && multi && !r.adopted) btns.push(`<button class="btn tiny" data-act="adopt" data-id="${r.id}">采纳</button>`);
    if (r.status !== 'pending' && !r.imported) btns.push(`<button class="btn tiny" data-act="retry" data-id="${r.id}">重试</button>`);
    return `
      <article class="reply ${r.adopted ? 'adopted' : ''} ${r.status}" id="i-${r.id}">
        <header><span class="dot" style="--c:${agentColor(r.agentId)}"></span><b>${esc(agentName(r.agentId))}</b>${r.adopted ? '<span class="badge good">已采纳</span>' : ''}${r.imported ? '<span class="badge">原软件里的旧记录</span>' : ''}</header>
        ${body}
        <footer><span class="meta">${esc(fmtMeta(r))}</span><span class="acts">${btns.join('')}</span></footer>
      </article>`;
  }

  function updateGroupActions(parentId) {
    const ga = document.getElementById(`ga-${parentId}`);
    if (!ga || !S.conv) return;
    const rs = siblings(parentId);
    const done = rs.filter((r) => r.status === 'done');
    const total = rs.reduce((s, r) => s + (r.costUsd ?? 0), 0);
    const parts = [];
    if (done.length >= 2 && rs.every((r) => r.status !== 'pending')) {
      parts.push(`<button class="btn small" data-act="to-discuss" data-id="${parentId}">🗣 让他们讨论一下</button>`);
    }
    if (rs.length > 1 && total) parts.push(`<span class="meta">本组合计 ${fmtCost(total)}</span>`);
    ga.innerHTML = parts.join('');
    // 采纳按钮依赖兄弟数量，刷新一下
    for (const r of rs) {
      const el = document.getElementById(`i-${r.id}`);
      if (el && rs.length > 1 && r.status === 'done' && !r.adopted && !$('[data-act="adopt"]', el)) placeItem(r);
    }
  }

  const KIND = {
    draft: '初稿', critique: '评审', revise: '修改', final: '最终版',
    speak: '发言', summary: '总结', plan: '拆分任务', part: '写分到的部分', merge: '合并',
  };
  const DSTATUS = { running: '进行中', done: '已完成', stopped: '已停止', error: '出错', interrupted: '被中断' };

  function discussionHtml(d) {
    const host = agentName(d.hostId);
    const steps = d.steps.map((s) => {
      const verdict = (s.kind === 'critique' || (s.kind === 'speak' && s.round > 1)) && s.status === 'done'
        ? (s.verdict === 'agree' ? '<span class="badge good">同意</span>' : s.verdict === 'object' ? '<span class="badge warn">有意见</span>' : '<span class="badge">未表态</span>')
        : '';
      const state = s.status === 'running' ? '<span class="thinking inline"><span></span><span></span><span></span></span>'
        : s.status === 'error' ? '<span class="badge bad">出错</span>'
        : s.status === 'cancelled' ? '<span class="badge">已取消</span>' : '';
      const assigned = s.part ? `<div class="step-part">分到：${esc(s.part)}</div>` : '';
      const content = assigned + (s.status === 'error' ? `<div class="error">${esc(s.error)}</div>` : s.text ? `<div class="md">${md(s.text)}</div>` : '');
      const label = s.kind === 'summary' ? '收尾' : s.round === 0 ? (d.mode === 'split' ? '分工' : '开场') : `第 ${s.round} 轮`;
      const via = s.via ? `<small class="muted">（${esc(agentName(s.via))} 代答）</small>` : '';
      return `
        <details class="step" data-sid="${s.id}" ${S.open.has(s.id) ? 'open' : ''}>
          <summary><span class="round">${label}</span><span class="dot" style="--c:${agentColor(s.agentId)}"></span>${esc(agentName(s.agentId))}${via} · ${KIND[s.kind] ?? s.kind} ${verdict}${state}<span class="meta">${esc(fmtMeta(s))}</span></summary>
          ${content}
        </details>`;
    }).join('');

    const notes = d.notes.length
      ? `<div class="notes">${d.notes.map((n) => `<div class="note">你插话：${esc(n.text)}</div>`).join('')}</div>` : '';

    let final = '';
    if (d.final) {
      const tag = d.status === 'stopped' ? '<span class="badge">提前停止，这是当时的方案</span>'
        : d.status === 'error' ? '<span class="badge bad">讨论出错，这是最后一版方案</span>'
        : d.consensus ? '<span class="badge good">全员同意</span>' : '<span class="badge warn">到轮数上限，见「仍有分歧」</span>';
      final = `
        <div class="final">
          <div class="final-head"><b>最终方案</b>${tag}<button class="btn tiny" data-act="copy-final" data-id="${d.id}">复制</button></div>
          <div class="md">${md(d.final)}</div>
        </div>`;
    }
    const err = d.status === 'error' ? `<div class="error">讨论中断：${esc(d.error)}</div>` : '';
    const MEMO = { pending: '发送中…', done: '已记下', error: '没发成功', skipped: '没发' };
    const memos = d.memos?.length ? `
      <div class="memos"><b>结论已发回各软件：</b>${d.memos.map((m) => `
        <span class="memo ${m.status}" title="${esc(m.error ?? m.text ?? '')}"><span class="dot" style="--c:${agentColor(m.agentId)}"></span>${esc(agentName(m.agentId))} ${MEMO[m.status] ?? m.status}</span>`).join('')}
      </div>` : '';
    const ctrl = d.status === 'running' ? `
      <div class="disc-ctrl">
        <input class="note-input" data-id="${d.id}" placeholder="插话：补充要求或纠正方向，下一步就会用上">
        <button class="btn small" data-act="note" data-id="${d.id}">插话</button>
        <button class="btn small danger" data-act="cancel" data-id="${d.id}">停止</button>
      </div>` : '';
    const members = d.participants.map((p) => `<span class="dot" style="--c:${agentColor(p)}"></span>${esc(agentName(p))}`).join(' ');

    return `
      <article class="discussion ${d.status}" id="i-${d.id}">
        <header>
          <div class="disc-title">🗣 ${MODE_NAME[d.mode] ?? '讨论'} <span class="badge">${DSTATUS[d.status] ?? d.status}</span>
            ${d.status === 'running' ? `<span class="muted">第 ${d.round}/${d.maxRounds} 轮</span>` : ''}
            <span class="meta">${esc(fmtCost(d.costUsd) ? `合计 ${fmtCost(d.costUsd)}` : '')}</span></div>
          <div class="disc-sub">主持：<span class="dot" style="--c:${agentColor(d.hostId)}"></span>${esc(host)}　成员：${members}</div>
          <div class="disc-task">${esc(d.task)}</div>
          ${d.files?.length ? `<div class="user-files">${d.files.map(fileLink).join('')}</div>` : ''}
        </header>
        <div class="steps">${steps}</div>
        ${notes}${err}${final}${memos}${ctrl}
      </article>`;
  }

  // ================= 输入区 =================

  function renderChips() {
    const box = $('#agent-chips');
    const list = chatAgents();
    if (!list.length) {
      box.innerHTML = '<span class="muted">还没有可用的 agent，去 ⚙ 设置 里添加</span>';
    } else {
      box.innerHTML = list.map((a) => `
        <button class="chip ${S.selected.has(a.id) ? 'on' : ''}" data-id="${a.id}" title="${esc(a.description)}" aria-pressed="${S.selected.has(a.id)}">
          <span class="dot" style="--c:${a.color}"></span>${esc(a.name)}
        </button>`).join('');
    }
    updateHint();
  }

  function updateHint() {
    const sel = chatAgents().filter((a) => S.selected.has(a.id));
    const hint = $('#compose-hint');
    if (!sel.length) hint.textContent = '先选一个 agent';
    else if (sel.length === 1) hint.textContent = `单发给 ${sel[0].name}`;
    else hint.textContent = `并排对比：${sel.map((a) => a.name).join('、')} 各回答一次，互相看不到`;
    localStorage.setItem('wb.selected', JSON.stringify([...S.selected]));
  }

  // ================= 附件 =================
  // 选好就上传（存到工作台 data/uploads），发送时只带 id
  const attachments = []; // { key, name, size, status: 'uploading' | 'done' | 'error', id, error }

  function fmtSize(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // 输入框和「发起讨论」对话框共用一份附件
  function renderAttachments() {
    const html = attachments.map((a) => `
      <span class="attach-chip ${a.status}" title="${esc(a.error || a.name)}">
        📄 ${esc(a.name)} <small>${a.status === 'uploading' ? '上传中…' : a.status === 'error' ? '上传失败' : fmtSize(a.size)}</small>
        <button type="button" data-remove="${a.key}" aria-label="去掉">✕</button>
      </span>`).join('');
    for (const box of [$('#attach-list'), $('#discuss-attach-list')]) {
      box.hidden = !attachments.length;
      box.innerHTML = html;
    }
  }

  async function addFiles(fileList) {
    for (const file of fileList) {
      const a = { key: Math.random().toString(36).slice(2), name: file.name || '粘贴的图片.png', size: file.size, status: 'uploading' };
      attachments.push(a);
      renderAttachments();
      fetch(`/api/uploads?name=${encodeURIComponent(a.name)}`, {
        method: 'POST',
        headers: { 'x-requested-with': 'workbench', 'content-type': file.type || 'application/octet-stream' },
        body: file,
      })
        .then(async (res) => {
          const data = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
          Object.assign(a, { status: 'done', id: data.id, name: data.name, size: data.size });
        })
        .catch((e) => { Object.assign(a, { status: 'error', error: e.message }); toast(`${a.name}：${e.message}`, 5000); })
        .finally(renderAttachments);
    }
  }

  function fileLink(f) {
    const url = `/api/files/${f.id.split('/').map(encodeURIComponent).join('/')}`;
    const img = /^image\/(png|jpeg|gif|webp)$/.test(f.mime ?? '');
    return img
      ? `<a class="file-thumb" href="${url}" target="_blank" rel="noopener"><img src="${url}" alt="${esc(f.name)}" loading="lazy"></a>`
      : `<a class="attach-chip done" href="${url}" target="_blank" rel="noopener">📄 ${esc(f.name)} <small>${fmtSize(f.size)}</small></a>`;
  }

  async function send() {
    const input = $('#input');
    const text = input.value.trim();
    if (attachments.some((a) => a.status === 'uploading')) return toast('附件还在上传，等一下');
    const files = attachments.filter((a) => a.status === 'done').map((a) => a.id);
    if (!text && !files.length) return;
    const agentIds = chatAgents().filter((a) => S.selected.has(a.id)).map((a) => a.id);
    if (!agentIds.length) return toast('先选一个 agent');
    $('#btn-send').disabled = true;
    try {
      const r = await api('POST', '/api/send', { convId: S.conv?.id, text, agentIds, files });
      input.value = '';
      attachments.length = 0;
      renderAttachments();
      autoGrow();
      if (S.conv?.id !== r.convId) await openConv(r.convId);
    } catch (e) {
      toast(e.message);
    } finally {
      $('#btn-send').disabled = false;
    }
  }

  // ================= 发起讨论 =================

  const MODE_INFO = {
    host: {
      host: '主持人', rounds: '最多几轮',
      hint: '流程：主持人出初稿 → 成员评审 → 全员同意就结束，否则主持人修改。到最大轮数后主持人出最终版，并列出仍有分歧的点。',
    },
    roundtable: {
      host: '主持人（第一个发言，最后总结）', rounds: '最多几轮',
      hint: '流程：主持人先说，成员按顺序一个接一个发言，每人都看得到前面所有人说的。第 2 轮起每人先表态，一轮里全员同意就停；最后主持人总结出最终方案。一个接一个发言，比主持模式慢。',
    },
    split: {
      host: '主持人（拆任务、合并）', rounds: '合并后最多评审几轮',
      hint: '流程：主持人把任务拆开、按「擅长什么」分给成员（自己也可以分一部分）→ 大家同时写自己那部分 → 主持人合并成一份 → 再像主持模式一样评审、修改。',
    },
  };
  const MODE_NAME = { host: '主持讨论', roundtable: '圆桌', split: '分工' };

  function renderModeInfo() {
    const info = MODE_INFO[$('#form-discuss').mode.value] ?? MODE_INFO.host;
    $('#discuss-host-label').textContent = info.host;
    $('#discuss-rounds-label').textContent = info.rounds;
    $('#discuss-mode-hint').textContent = info.hint;
  }

  function openDiscussDialog({ task = '', memberIds = null, fromGroupId = null } = {}) {
    const dlg = $('#dlg-discuss');
    const form = $('#form-discuss');
    const list = chatAgents();
    if (list.length < 2) return toast('讨论至少需要两个启用的 agent');
    const chosen = (memberIds ?? [...S.selected]).filter((id) => list.some((a) => a.id === id));
    form.task.value = task;
    form.host.innerHTML = list.map((a) => `<option value="${a.id}">${esc(a.name)}</option>`).join('');
    form.host.value = chosen[0] ?? list[0].id;
    const renderMembers = () => {
      const host = form.host.value;
      const prev = new Set($$('input', $('#discuss-members')).filter((i) => i.checked).map((i) => i.value));
      const pick = prev.size ? prev : new Set(chosen.length > 1 ? chosen : list.map((a) => a.id));
      $('#discuss-members').innerHTML = list.filter((a) => a.id !== host).map((a) => `
        <label><input type="checkbox" value="${a.id}" ${pick.has(a.id) ? 'checked' : ''}><span class="dot" style="--c:${a.color}"></span>${esc(a.name)}</label>`).join('');
    };
    $('#discuss-members').innerHTML = '';
    renderMembers();
    form.host.onchange = renderMembers;
    form.mode.onchange = renderModeInfo;
    renderModeInfo();
    dlg.dataset.fromGroup = fromGroupId ?? '';
    // 从并排对比升级：原消息的附件自动带上
    const groupFiles = fromGroupId ? S.conv?.items.find((i) => i.id === fromGroupId)?.files ?? [] : [];
    const gBox = $('#discuss-group-files');
    gBox.hidden = !groupFiles.length;
    gBox.innerHTML = groupFiles.map(fileLink).join('');
    renderAttachments();
    dlg.showModal();
    form.task.focus();
  }

  async function submitDiscussion() {
    const dlg = $('#dlg-discuss');
    const form = $('#form-discuss');
    const participantIds = $$('input:checked', $('#discuss-members')).map((i) => i.value);
    if (attachments.some((a) => a.status === 'uploading')) return toast('附件还在上传，等一下');
    const files = attachments.filter((a) => a.status === 'done').map((a) => a.id);
    try {
      const r = await api('POST', '/api/discussions', {
        convId: S.conv?.id,
        task: form.task.value,
        mode: form.mode.value,
        hostId: form.host.value,
        participantIds,
        maxRounds: Number(form.rounds.value),
        writeBack: form.writeBack.checked,
        fromGroupId: dlg.dataset.fromGroup || undefined,
        files,
      });
      dlg.close();
      attachments.length = 0;
      renderAttachments();
      if (!dlg.dataset.fromGroup) { $('#input').value = ''; autoGrow(); }
      if (S.conv?.id !== r.convId) await openConv(r.convId);
    } catch (e) {
      toast(e.message);
    }
  }

  // ================= 设置 =================

  function openSettings() {
    renderAgentList();
    $('#preset-select').innerHTML = S.presets.map((p) => `<option value="${p.id}">${esc(p.label)}</option>`).join('');
    if (!S.editing) editAgent(S.agents[0] ? structuredClone(S.agents[0]) : null);
    $('#dlg-settings').showModal();
  }

  function typeLabel(t) {
    return S.types.find((x) => x.type === t)?.label ?? t;
  }

  function renderAgentList() {
    $('#agent-list').innerHTML = S.agents.map((a, i) => `
      <li class="${S.editing?.id === a.id ? 'active' : ''} ${a.enabled ? '' : 'off'}" data-id="${a.id}">
        <span class="dot" style="--c:${a.color}"></span>
        <span class="a-name">${esc(a.name)}<small>${esc(typeLabel(a.type))}${a.discussOnly ? ' · 只在讨论中用' : ''}</small></span>
        <span class="a-acts">
          <button class="btn tiny ghost" data-move="-1" ${i === 0 ? 'disabled' : ''} aria-label="上移">↑</button>
          <button class="btn tiny ghost" data-move="1" ${i === S.agents.length - 1 ? 'disabled' : ''} aria-label="下移">↓</button>
          <label class="switch" title="启用/停用"><input type="checkbox" data-toggle ${a.enabled ? 'checked' : ''}><span></span></label>
        </span>
      </li>`).join('') || '<li class="muted">还没有 agent</li>';
  }

  function editAgent(agent) {
    S.editing = agent;
    renderAgentList();
    renderAgentForm();
  }

  function fieldHtml(f, value, config = {}) {
    const id = `f-${f.key}`;
    const help = f.help ? `<small class="help">${esc(f.help)}</small>` : '';
    let input;
    switch (f.type) {
      case 'choices':
        // 读到的可选项，跟着 agent 一起保存，下次打开设置不用再读
        return `<input type="hidden" id="${id}" name="${f.key}" value="${esc(JSON.stringify(value || {}))}">`;
      case 'choice': {
        const opts = [...f.options];
        for (const o of config.choices?.[f.key] ?? []) if (!opts.some((x) => x.value === o.value)) opts.push(o);
        if (value && !opts.some((x) => x.value === value)) opts.push({ value, label: value });
        input = `<select id="${id}" name="${f.key}">${opts.map((o) => `<option value="${esc(o.value)}" ${o.value === (value ?? '') ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
        if (f.fetch && f.key === 'model') input = `<div class="with-btn">${input}<button type="button" class="btn tiny" data-act="choices">读取可选项</button></div>`;
        break;
      }
      case 'secret':
        input = `<input id="${id}" name="${f.key}" type="password" value="${esc(value)}" placeholder="${value ? '' : '未设置'}" autocomplete="new-password">`;
        break;
      case 'select':
        input = `<select id="${id}" name="${f.key}">${f.options.map((o) => `<option value="${esc(o.value)}" ${o.value === value ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
        break;
      case 'lines':
        input = `<textarea id="${id}" name="${f.key}" rows="4" spellcheck="false">${esc((value ?? []).join('\n'))}</textarea>`;
        break;
      case 'number':
        input = `<input id="${id}" name="${f.key}" type="number" step="any" value="${esc(value)}">`;
        break;
      default:
        input = `<input id="${id}" name="${f.key}" value="${esc(value)}" placeholder="${esc(f.placeholder ?? '')}" spellcheck="false" ${f.modelPicker ? `list="models-${f.key}"` : ''}>`;
        if (f.modelPicker) input = `<div class="with-btn">${input}<button type="button" class="btn tiny" data-act="models" data-key="${f.key}">拉取模型列表</button></div><datalist id="models-${f.key}"></datalist>`;
    }
    return `<label for="${id}">${esc(f.label)}${f.required ? ' *' : ''}</label>${input}${help}`;
  }

  function renderAgentForm() {
    const form = $('#agent-form');
    const a = S.editing;
    if (!a) { form.innerHTML = '<p class="muted">左边选一个 agent 编辑，或从模板添加。</p>'; return; }
    const type = S.types.find((t) => t.type === a.type);
    const viaOptions = S.agents.filter((x) => x.id !== a.id && !S.types.find((t) => t.type === x.type)?.native);
    const viaHelp = type?.native
      ? '软件本体参加讨论时，每一轮改用这个 API agent 代答，不在软件里留会话；讨论完只把结论发回软件。选「用它自己」就直接用它的登录 / 订阅，每一步开一个一次性会话（dsh 的不会出现在桌面版侧栏；Antigravity 的存在命令行自己的数据里（~/.gemini/antigravity-cli），App 里看不到；Claude Code 的不存盘）。不选就不能参加讨论'
      : '一般留空（API agent 自己就能讨论）';
    form.innerHTML = `
      <h4>${a.id ? `编辑：${esc(a.name)}` : '添加新 agent'}</h4>
      <div class="grid2">
        <label for="f-name">名字 *</label><input id="f-name" name="name" value="${esc(a.name)}">
        <label for="f-color">颜色</label><input id="f-color" name="color" type="color" value="${esc(a.color || '#888888')}">
        <label for="f-desc">擅长什么</label><input id="f-desc" name="description" value="${esc(a.description)}" placeholder="以后“自动推荐发给谁”会用到">
        <label for="f-persona">角色设定</label><textarea id="f-persona" name="persona" rows="2" placeholder="可空。例：你是我的健身教练，说话简短。">${esc(a.persona)}</textarea>
        <label for="f-enabled">启用</label><input id="f-enabled" name="enabled" type="checkbox" ${a.enabled !== false ? 'checked' : ''}>
        <label for="f-discussOnly">只在讨论中用</label><input id="f-discussOnly" name="discussOnly" type="checkbox" ${a.discussOnly ? 'checked' : ''} title="勾上后不出现在发消息的勾选里，只给软件本体讨论时代答">
        <label for="f-discussVia">讨论时改用</label>
        <div><select id="f-discussVia" name="discussVia"><option value="">（不改用）</option>${type?.native ? `<option value="_self" ${a.discussVia === '_self' ? 'selected' : ''}>${a.type === 'whatsapp' ? '用它自己（每一步都真的发一条 WhatsApp）' : '用它自己（一次性会话，用它的登录 / 订阅）'}</option>` : ''}${viaOptions.map((x) => `<option value="${x.id}" ${x.id === a.discussVia ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select><small class="help">${esc(viaHelp)}</small></div>
        <label for="f-type">接入类型</label>
        <select id="f-type" name="type">${S.types.map((t) => `<option value="${t.type}" ${t.type === a.type ? 'selected' : ''}>${esc(t.label)}</option>`).join('')}</select>
      </div>
      <p class="help">${esc(type?.description ?? '')}</p>
      <div class="grid2">${(type?.fields ?? []).map((f) => fieldHtml(f, a.config?.[f.key] ?? f.default ?? '', a.config ?? {})).join('')}</div>
      <div class="form-btns">
        <button type="submit" class="btn primary">保存</button>
        <button type="button" class="btn" data-act="test">测试连接</button>
        ${a.id ? '<button type="button" class="btn danger" data-act="delete">删除</button>' : ''}
      </div>
      <div id="test-result" class="test-result"></div>`;
    form.type.onchange = () => { S.editing = readForm(); renderAgentForm(); };
  }

  function readForm() {
    const form = $('#agent-form');
    const a = S.editing;
    const type = S.types.find((t) => t.type === form.type.value);
    const config = {};
    for (const f of type.fields) {
      const el = form.elements[f.key];
      if (!el) continue;
      if (f.type === 'choices') {
        try { config[f.key] = JSON.parse(el.value || '{}'); } catch { config[f.key] = {}; }
      } else config[f.key] = f.type === 'lines' ? el.value.split('\n') : el.value;
    }
    return {
      id: a.id ?? null,
      name: form.name.value,
      color: form.color.value,
      description: form.description.value,
      persona: form.persona.value,
      enabled: form.enabled.checked,
      discussOnly: form.discussOnly.checked,
      discussVia: form.discussVia.value,
      type: type.type,
      config,
    };
  }

  async function saveAgent(e) {
    e.preventDefault();
    try {
      const saved = await api('POST', '/api/agents', readForm());
      S.editing = saved;
      if (!S.agents.some((a) => a.id === saved.id)) S.agents.push(saved);
      if (saved.enabled && !S.selected.size) S.selected.add(saved.id);
      renderAgentList();
      renderAgentForm();
      toast('已保存');
    } catch (err) {
      toast(err.message);
    }
  }

  async function agentFormAction(act, btn) {
    const out = $('#test-result');
    if (act === 'test') {
      out.className = 'test-result';
      out.textContent = '测试中…（命令行 agent 可能要几十秒）';
      try {
        const r = await api('POST', '/api/agents/test', readForm());
        out.className = 'test-result ok';
        out.textContent = `✓ ${(r.ms / 1000).toFixed(1)} 秒，回复：${r.text}`;
      } catch (err) {
        out.className = 'test-result bad';
        out.textContent = `✗ ${err.message}`;
      }
    } else if (act === 'delete') {
      if (!confirm(`删除「${S.editing.name}」？历史对话会保留。`)) return;
      try {
        await api('DELETE', `/api/agents/${S.editing.id}`);
        S.agents = S.agents.filter((a) => a.id !== S.editing.id);
        S.selected.delete(S.editing.id);
        editAgent(S.agents[0] ? structuredClone(S.agents[0]) : null);
        renderChips();
      } catch (err) { toast(err.message); }
    } else if (act === 'choices') {
      btn.disabled = true;
      const old = btn.textContent;
      btn.textContent = '读取中…';
      try {
        const draft = readForm();
        draft.config.choices = await api('POST', '/api/agents/choices', draft);
        S.editing = { ...S.editing, ...draft };
        renderAgentForm();
        toast(`读到 ${draft.config.choices.model.length} 个模型、${draft.config.choices.effort.length} 档推理强度。选好后点保存`, 5000);
      } catch (err) {
        toast(err.message, 6000);
        btn.disabled = false;
        btn.textContent = old;
      }
    } else if (act === 'models') {
      btn.disabled = true;
      try {
        const r = await api('POST', '/api/agents/models', readForm());
        $(`#models-${btn.dataset.key}`).innerHTML = r.models.map((m) => `<option value="${esc(m)}">`).join('');
        toast(`拉到 ${r.models.length} 个模型，点输入框选择`);
        $(`#f-${btn.dataset.key}`).focus();
      } catch (err) {
        toast(err.message, 5000);
      } finally {
        btn.disabled = false;
      }
    }
  }

  async function renderAccess() {
    const ul = $('#access-links');
    ul.innerHTML = '<li class="muted">读取中…</li>';
    try {
      const r = await api('GET', '/api/access');
      ul.innerHTML = r.links.length
        ? r.links.map((l) => `<li><b>${esc(l.label)}</b><div class="with-btn"><input readonly value="${esc(l.url)}"><button class="btn tiny" data-copy="${esc(l.url)}">复制</button></div></li>`).join('')
        : '<li class="muted">没检测到局域网或 Tailscale 地址。装好 Tailscale 并登录后刷新这里。</li>';
    } catch (e) {
      ul.innerHTML = `<li class="error">${esc(e.message)}</li>`;
    }
  }

  // ================= WhatsApp =================

  const WA_STATUS = { off: '未连接', connecting: '连接中…', qr: '等你扫码', open: '已连接', 'logged-out': '已退出关联', error: '出错' };

  async function loadWhatsApp() {
    try { S.wa = await api('GET', '/api/whatsapp'); } catch (e) { S.wa = { status: 'error', error: e.message }; }
    renderWhatsApp();
    loadWaChats();
  }

  // 最近有消息往来的聊天：认证账号（比如 Muse）不显示号码，从这里点选
  async function loadWaChats() {
    if (!S.wa?.linked) return;
    try { S.waChats = (await api('GET', '/api/whatsapp/chats')).chats; } catch { S.waChats = []; }
    renderWhatsApp();
  }

  async function useWaChat(agentId, jid) {
    const a = agentById(agentId);
    if (!a) return;
    try {
      const saved = await api('POST', '/api/agents', { ...a, config: { ...a.config, to: jid } });
      S.agents = S.agents.map((x) => (x.id === saved.id ? saved : x));
      renderWhatsApp();
      toast(`已把「${a.name}」的对话设为这个聊天`);
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  function renderWhatsApp() {
    const box = $('#wa-box');
    if (!box || !S.wa) return;
    const w = S.wa;
    const parts = [`<p><b>状态：</b>${esc(WA_STATUS[w.status] ?? w.status)}${w.me ? `（${esc(w.me.split(':')[0].split('@')[0])}）` : ''}</p>`];
    if (w.error) parts.push(`<p class="error">${esc(w.error)}</p>`);
    if (w.status === 'qr') {
      parts.push(w.qr
        ? `<img class="wa-qr" src="${esc(w.qr)}" alt="WhatsApp 关联二维码">`
        : `<textarea readonly rows="3">${esc(w.qrText ?? '')}</textarea>`);
      parts.push('<p class="hint">手机 WhatsApp → 设置 → 已关联的设备 → 关联新设备，扫上面的码。二维码过一会儿会自动换新。</p>');
    }
    const btns = [];
    if (['off', 'logged-out', 'error'].includes(w.status)) btns.push(`<button class="btn primary" data-wa="connect">${w.linked ? '重新连接' : '开始关联（显示二维码）'}</button>`);
    if (w.linked || w.status === 'open') btns.push('<button class="btn danger" data-wa="logout">退出关联</button>');
    parts.push(`<div class="form-btns">${btns.join('')}</div>`);
    parts.push('<p class="hint">关联后就能直接给 Muse 发（它的对象已填好 muse）。想发给别的联系人：在下面「最近的聊天」里点「设为…的对话」，或到「Agent」里填号码。</p>');
    if (w.linked) {
      const waAgents = S.agents.filter((a) => a.type === 'whatsapp');
      const chats = S.waChats ?? [];
      parts.push(`<h4 class="wa-chats-head">最近的聊天 <button class="btn small ghost" data-wa-refresh>刷新</button></h4>`);
      parts.push(chats.length
        ? `<ul class="wa-chats">${chats.map((c) => `
            <li>
              <div><b>${esc(c.name || '（没有名字）')}</b> <small>${esc(c.jid)}</small>
                ${c.preview ? `<div class="hint">${esc(c.preview)}</div>` : ''}</div>
              <div>${waAgents.map((a) => (a.config.to === c.jid
                ? `<span class="hint">已是「${esc(a.name)}」的对话</span>`
                : `<button class="btn small" data-wa-use="${esc(a.id)}" data-jid="${esc(c.jid)}">设为「${esc(a.name)}」的对话</button>`)).join(' ')}</div>
            </li>`).join('')}</ul>`
        : '<p class="hint">还没有。工作台连上以后，有新消息进出的聊天会出现在这里：在手机上给 Muse 发一条（或等它发来一条）再点「刷新」。</p>');
    }
    box.innerHTML = parts.join('');
    $$('[data-wa-use]', box).forEach((b) => { b.onclick = () => useWaChat(b.dataset.waUse, b.dataset.jid); });
    const rf = $('[data-wa-refresh]', box);
    if (rf) rf.onclick = loadWaChats;
  }

  async function whatsappAction(act) {
    try {
      if (act === 'logout' && !confirm('退出 WhatsApp 关联？之后要重新扫码。')) return;
      S.wa = await api('POST', `/api/whatsapp/${act}`);
      renderWhatsApp();
    } catch (e) {
      toast(e.message, 5000);
    }
  }

  // ================= 事件绑定 =================

  function autoGrow() {
    const t = $('#input');
    t.style.height = 'auto';
    t.style.height = `${Math.min(t.scrollHeight, window.innerHeight * 0.4)}px`;
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // 非 https 下手机浏览器可能不给剪贴板权限，退回老办法
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast('已复制');
  }

  function bindUi() {
    $('#btn-new').onclick = newConv;
    $('#btn-menu').onclick = () => document.body.classList.toggle('side-open');
    $('#scrim').onclick = () => document.body.classList.remove('side-open');
    $('#btn-send').onclick = send;
    $('#btn-attach').onclick = () => $('#file-input').click();
    $('#file-input').onchange = (e) => { addFiles([...e.target.files]); e.target.value = ''; };
    const removeAttachment = (e) => {
      const key = e.target.closest('[data-remove]')?.dataset.remove;
      const i = attachments.findIndex((a) => a.key === key);
      if (i >= 0) { attachments.splice(i, 1); renderAttachments(); }
    };
    $('#attach-list').onclick = removeAttachment;
    $('#discuss-attach-list').onclick = removeAttachment;
    $('#btn-discuss-attach').onclick = () => $('#file-input').click();
    // 讨论对话框里也能拖文件、粘贴截图
    const dForm = $('#form-discuss');
    dForm.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) e.preventDefault(); });
    dForm.addEventListener('drop', (e) => {
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    });
    dForm.task.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    // 拖文件进来、粘贴截图
    const composer = $('#composer');
    composer.addEventListener('dragover', (e) => { if ([...(e.dataTransfer?.types ?? [])].includes('Files')) { e.preventDefault(); composer.classList.add('dropping'); } });
    composer.addEventListener('dragleave', () => composer.classList.remove('dropping'));
    composer.addEventListener('drop', (e) => {
      composer.classList.remove('dropping');
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      addFiles([...e.dataTransfer.files]);
    });
    $('#input').addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length) { e.preventDefault(); addFiles(files); }
    });
    $('#btn-discuss').onclick = () => openDiscussDialog({ task: $('#input').value.trim() });
    $('#btn-settings').onclick = openSettings;
    $('#input').addEventListener('input', autoGrow);
    $('#input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
    });

    $$('.side-tab').forEach((t) => { t.onclick = () => showSide(t.dataset.side); });
    $('#native-agent').onchange = (e) => { S.nativeAgent = e.target.value; loadNativeSessions(); };
    $('#native-refresh').onclick = loadNativeSessions;
    $('#native-list').onclick = (e) => {
      const item = e.target.closest('[data-i]');
      if (item) openPreview(S.nativeSessions[Number(item.dataset.i)]);
    };

    $('#conv-title').onclick = async () => {
      if (!S.conv) return;
      const t = prompt('对话标题', S.conv.title);
      if (t) api('PATCH', `/api/conversations/${S.conv.id}`, { title: t }).catch((e) => toast(e.message));
    };

    $('#conv-list').onclick = async (e) => {
      const del = e.target.closest('[data-del]');
      if (del) {
        e.stopPropagation();
        if (confirm('删除这个对话？')) api('DELETE', `/api/conversations/${del.dataset.del}`).catch((er) => toast(er.message));
        return;
      }
      const item = e.target.closest('.conv-item');
      if (item) openConv(item.dataset.id);
    };

    $('#agent-chips').onclick = (e) => {
      const chip = e.target.closest('.chip');
      if (!chip) return;
      const id = chip.dataset.id;
      if (S.selected.has(id)) S.selected.delete(id); else S.selected.add(id);
      renderChips();
    };

    // 消息区里的按钮
    $('#messages').addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-act]');
      if (!btn || !S.conv) return;
      const { act, id } = btn.dataset;
      const base = `/api/conversations/${S.conv.id}/items/${id}`;
      const item = S.conv.items.find((x) => x.id === id);
      try {
        if (act === 'copy') copy(item.text);
        else if (act === 'copy-final') copy(item.final);
        else if (act === 'adopt') await api('POST', `${base}/adopt`);
        else if (act === 'retry') await api('POST', `${base}/retry`);
        else if (act === 'cancel') await api('POST', `${base}/cancel`);
        else if (act === 'note') {
          const input = $(`.note-input[data-id="${id}"]`);
          await api('POST', `${base}/note`, { text: input.value });
          input.value = '';
          toast('已插话，下一步就会用上');
        } else if (act === 'to-discuss') {
          openDiscussDialog({ task: item.text, memberIds: siblings(id).filter((r) => r.status === 'done').map((r) => r.agentId), fromGroupId: id });
        }
      } catch (er) {
        toast(er.message);
      }
    });
    $('#messages').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.target.classList.contains('note-input')) {
        e.preventDefault();
        $(`[data-act="note"][data-id="${e.target.dataset.id}"]`)?.click();
      }
    });
    $('#messages').addEventListener('toggle', (e) => {
      const sid = e.target.dataset?.sid;
      if (sid) (e.target.open ? S.open.add(sid) : S.open.delete(sid));
    }, true);

    // 讨论对话框
    $('#form-discuss').addEventListener('submit', (e) => {
      if (e.submitter?.value === 'ok') { e.preventDefault(); submitDiscussion(); }
    });

    // 设置
    $('#dlg-settings').addEventListener('click', (e) => {
      if (e.target.closest('[data-close]') || e.target === $('#dlg-settings')) $('#dlg-settings').close();
      const copyBtn = e.target.closest('[data-copy]');
      if (copyBtn) copy(copyBtn.dataset.copy);
      const waBtn = e.target.closest('[data-wa]');
      if (waBtn) whatsappAction(waBtn.dataset.wa);
    });
    $$('.tab').forEach((t) => {
      t.onclick = () => {
        $$('.tab').forEach((x) => x.classList.toggle('active', x === t));
        $$('[data-tab-body]').forEach((b) => b.classList.toggle('hidden', b.dataset.tabBody !== t.dataset.tab));
        if (t.dataset.tab === 'access') renderAccess();
        if (t.dataset.tab === 'whatsapp') loadWhatsApp();
      };
    });
    $('#agent-list').addEventListener('click', async (e) => {
      const li = e.target.closest('li[data-id]');
      if (!li) return;
      const agent = S.agents.find((a) => a.id === li.dataset.id);
      const mv = e.target.closest('[data-move]');
      if (mv) {
        const ids = S.agents.map((a) => a.id);
        const i = ids.indexOf(agent.id);
        const j = i + Number(mv.dataset.move);
        [ids[i], ids[j]] = [ids[j], ids[i]];
        await api('POST', '/api/agents/reorder', { ids }).catch((er) => toast(er.message));
        return;
      }
      if (e.target.closest('.switch')) return;
      editAgent(structuredClone(agent));
    });
    $('#agent-list').addEventListener('change', async (e) => {
      if (!e.target.matches('[data-toggle]')) return;
      const agent = S.agents.find((a) => a.id === e.target.closest('li').dataset.id);
      try {
        await api('POST', '/api/agents', { ...agent, enabled: e.target.checked });
      } catch (er) {
        e.target.checked = !e.target.checked;
        toast(er.message);
      }
    });
    $('#btn-add-agent').onclick = () => {
      const p = S.presets.find((x) => x.id === $('#preset-select').value);
      editAgent({
        id: null, name: p.name, color: p.color, description: p.description ?? '', persona: '', enabled: true,
        discussOnly: !!p.discussOnly, discussVia: p.discussVia === '_self' || S.agents.some((x) => x.id === p.discussVia) ? p.discussVia : '',
        type: p.type, config: structuredClone(p.config),
      });
      $('#f-name').focus();
    };
    $('#agent-form').addEventListener('submit', saveAgent);
    $('#agent-form').addEventListener('click', (e) => {
      const btn = e.target.closest('[data-act]');
      if (btn) agentFormAction(btn.dataset.act, btn);
    });
  }

  init().catch((e) => {
    document.body.innerHTML = `<p style="padding:2em;font:16px sans-serif">工作台加载失败：${esc(e.message)}</p>`;
  });
})();

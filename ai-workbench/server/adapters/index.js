// 适配器注册表 —— 工作台的“插件口”。
//
// 要支持一种新的接入方式：在本目录新建一个文件，导出
//   { type, label, description, fields, chat({config, system, messages, signal, session}), listModels?() }
// 然后在下面的列表里加一行。设置页会根据 fields 自动生成表单。
//
// chat() 返回 { text, usage?: {input, output}, costUsd?, sessionId? }，出错直接 throw。
//
// 「软件本体」类（native: true）：对话存在 agent 自己的会话里。工作台记住会话 id，
// 下次通过 session.sessionId 传回来接着聊；可选 listSessions() / readSession() 给侧栏读原生历史。
import openai from './openai.js';
import anthropic from './anthropic.js';
import cli from './cli.js';
import acp from './acp.js';
import claudeCode from './claude-code.js';
import whatsapp from './whatsapp.js';
import mock from './mock.js';

const ADAPTERS = new Map();
for (const a of [openai, anthropic, acp, claudeCode, whatsapp, cli, mock]) registerAdapter(a);

export function registerAdapter(adapter) {
  for (const k of ['type', 'label', 'fields', 'chat']) {
    if (!adapter[k]) throw new Error(`适配器缺少 ${k}`);
  }
  ADAPTERS.set(adapter.type, adapter);
}

export function getAdapter(type) {
  return ADAPTERS.get(type);
}

export function listAdapterTypes() {
  return [...ADAPTERS.values()].map((a) => ({
    type: a.type,
    label: a.label,
    description: a.description ?? '',
    fields: a.fields,
    canListModels: typeof a.listModels === 'function',
    native: !!a.native,
    hasHistory: typeof a.listSessions === 'function',
  }));
}

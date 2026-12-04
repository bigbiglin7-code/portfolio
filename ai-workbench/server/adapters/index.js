// 适配器注册表 —— 工作台的“插件口”。
//
// 要支持一种新的接入方式：在本目录新建一个文件，导出
//   { type, label, description, fields, chat({config, system, messages, signal}), listModels?() }
// 然后在下面的列表里加一行。设置页会根据 fields 自动生成表单。
//
// chat() 返回 { text, usage?: {input, output}, costUsd? }，出错直接 throw。
import openai from './openai.js';
import anthropic from './anthropic.js';
import cli from './cli.js';
import mock from './mock.js';

const ADAPTERS = new Map();
for (const a of [openai, anthropic, cli, mock]) registerAdapter(a);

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
  }));
}

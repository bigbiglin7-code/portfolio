// Claude API（Anthropic 官方 SDK）。用 Claude Code 软件本体请选“命令行”类型。
import Anthropic from '@anthropic-ai/sdk';
import { PRICE_FIELDS, TIMEOUT_FIELD } from './common.js';
import { fileParts, textFileBlock, otherFileNote } from '../attachments.js';

// 带附件的消息 → Claude API 的内容块：图片、PDF 直接发，文字文件放进文字里
export function toAnthropic(m) {
  if (!m.files?.length) return { role: m.role, content: m.content };
  const blocks = [];
  const texts = [];
  for (const p of fileParts(m.files)) {
    if (p.kind === 'image') blocks.push({ type: 'image', source: { type: 'base64', media_type: p.mime, data: p.data } });
    else if (p.kind === 'pdf') blocks.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: p.data }, title: p.name });
    else texts.push(p.kind === 'text' ? textFileBlock(p) : otherFileNote(p));
  }
  const text = [m.content, ...texts].filter(Boolean).join('\n\n');
  if (text) blocks.push({ type: 'text', text });
  return { role: m.role, content: blocks };
}

// 这些模型支持服务端拒答兜底（被安全策略拒绝时自动换模型重答）
const FALLBACK_MODELS = new Set(['claude-opus-5-5', 'claude-opus-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-fable-5-1']);

export default {
  type: 'anthropic',
  label: 'Claude API',
  description: '直接调用 Anthropic API。Key 留空时使用电脑上 `ant auth login` 的登录或 ANTHROPIC_API_KEY 环境变量。',
  fields: [
    { key: 'apiKey', label: 'API Key（可空）', type: 'secret' },
    { key: 'model', label: '模型名', type: 'text', required: true, default: 'claude-opus-5-5', modelPicker: true },
    { key: 'maxTokens', label: '最大输出 token', type: 'number', default: 16000 },
    { key: 'baseUrl', label: 'API 地址（一般留空）', type: 'text' },
    ...PRICE_FIELDS,
    TIMEOUT_FIELD,
  ],

  async chat({ config, system, messages, signal }) {
    const client = makeClient(config);
    const params = {
      model: config.model,
      max_tokens: Number(config.maxTokens) || 16000,
      messages: messages.map(toAnthropic),
      ...(system ? { system } : {}),
    };
    const resp = FALLBACK_MODELS.has(config.model)
      ? await client.beta.messages.create(
          { ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' },
          { signal },
        )
      : await client.messages.create(params, { signal });

    if (resp.stop_reason === 'refusal') {
      const cat = resp.stop_details?.category;
      throw new Error(`Claude 拒绝回答${cat ? `（类别：${cat}）` : ''}`);
    }
    const text = resp.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const u = resp.usage ?? {};
    return {
      text,
      usage: {
        input: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        output: u.output_tokens,
      },
    };
  },

  async listModels({ config }) {
    const client = makeClient(config);
    const ids = [];
    for await (const m of client.models.list()) ids.push(m.id);
    return ids;
  },
};

function makeClient(config) {
  return new Anthropic({
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.baseUrl ? { baseURL: config.baseUrl } : {}),
  });
}

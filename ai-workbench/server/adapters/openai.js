// OpenAI 兼容接口：DeepSeek、Gemini、Meta Muse、Kimi、OpenAI……大多数模型服务都支持这种格式
import { readJsonOrThrow, trimSlash, PRICE_FIELDS, TIMEOUT_FIELD } from './common.js';

export default {
  type: 'openai',
  label: 'OpenAI 兼容 API',
  description: '填地址、Key、模型名即可。DeepSeek、Gemini、Meta Muse、Kimi、OpenAI 等都兼容。',
  fields: [
    { key: 'baseUrl', label: 'API 地址', type: 'text', required: true, placeholder: 'https://api.deepseek.com' },
    { key: 'apiKey', label: 'API Key', type: 'secret' },
    { key: 'model', label: '模型名', type: 'text', required: true, modelPicker: true },
    { key: 'maxTokens', label: '最大输出 token（可空）', type: 'number' },
    ...PRICE_FIELDS,
    TIMEOUT_FIELD,
  ],

  async chat({ config, system, messages, signal }) {
    const body = {
      model: config.model,
      messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages],
    };
    if (config.maxTokens) body.max_tokens = Number(config.maxTokens);
    const res = await fetch(`${trimSlash(config.baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: headers(config),
      body: JSON.stringify(body),
      signal,
    });
    const data = await readJsonOrThrow(res);
    const content = data.choices?.[0]?.message?.content ?? '';
    const text = Array.isArray(content) ? content.map((p) => p.text ?? '').join('') : String(content);
    if (!text && data.choices?.[0]?.finish_reason) {
      throw new Error(`模型没有返回内容（finish_reason: ${data.choices[0].finish_reason}）`);
    }
    return {
      text,
      usage: { input: data.usage?.prompt_tokens, output: data.usage?.completion_tokens },
    };
  },

  async listModels({ config, signal }) {
    const res = await fetch(`${trimSlash(config.baseUrl)}/models`, { headers: headers(config), signal });
    const data = await readJsonOrThrow(res);
    return (data.data ?? []).map((m) => String(m.id).replace(/^models\//, '')).sort();
  },
};

function headers(config) {
  const h = { 'content-type': 'application/json' };
  if (config.apiKey) h.authorization = `Bearer ${config.apiKey}`;
  return h;
}

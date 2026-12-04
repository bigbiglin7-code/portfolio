// 适配器共用的小工具和字段定义

export const PRICE_FIELDS = [
  { key: 'priceIn', label: '输入单价（美元/百万 token，可空）', type: 'number', help: '填了才能算出花费；不填只显示 token 数' },
  { key: 'priceOut', label: '输出单价（美元/百万 token，可空）', type: 'number' },
];

export const TIMEOUT_FIELD = { key: 'timeoutSec', label: '超时（秒）', type: 'number', default: 300 };

export function trimSlash(url) {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

export async function readJsonOrThrow(res) {
  const raw = await res.text();
  if (!res.ok) {
    let msg = raw;
    try {
      const j = JSON.parse(raw);
      msg = j.error?.message ?? j.message ?? raw;
    } catch { /* 原样显示 */ }
    throw new Error(`HTTP ${res.status}：${String(msg).slice(0, 400)}`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(`返回的不是 JSON：${raw.slice(0, 200)}`);
  }
}

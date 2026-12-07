// 测试用假 agent：不花钱，用来试界面和讨论流程
import { textOf } from '../attachments.js';

export default {
  type: 'mock',
  label: '测试用假 agent',
  description: '不联网、不花钱，固定回一段文字。讨论时第 1 轮提意见，之后同意。',
  fields: [{ key: 'delayMs', label: '模拟耗时（毫秒）', type: 'number', default: 800 }],

  async chat({ config, messages, signal }) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, Number(config.delayMs) || 0);
      signal?.addEventListener('abort', () => { clearTimeout(t); reject(new Error('已取消')); }, { once: true });
    });
    const last = textOf(messages.at(-1));
    if (last.includes('请审阅这份方案')) {
      return last.includes('第 1 轮')
        ? { text: '结论：有意见\n- 建议加上热身和拉伸\n- 每周至少留一天休息', usage: { input: 100, output: 20 } }
        : { text: '结论：同意\n修改后的方案可以执行。', usage: { input: 100, output: 10 } };
    }
    const head = last.replace(/\s+/g, ' ').slice(0, 80);
    return { text: `（假回复）我收到了：**${head}**\n\n- 第一点\n- 第二点`, usage: { input: 50, output: 30 } };
  },

  async listModels() {
    return ['mock-1'];
  },
};

// WhatsApp：工作台用你的 WhatsApp（已关联设备）给某个联系人（Muse）发消息、等回复。
// 对话就留在你和 Muse 的 WhatsApp 聊天里。只发你写的那一条，不带系统提示和历史，尽量少发。
import { TIMEOUT_FIELD } from './common.js';
import { getWhatsApp, toJid } from '../whatsapp.js';

export default {
  type: 'whatsapp',
  label: 'WhatsApp',
  description: '通过你自己的 WhatsApp（设置 → WhatsApp 扫码关联）给联系人发消息、收回复。非官方方式，违反 WhatsApp 自动化条款，有封号风险；每次只发你写的那一条。',
  native: true,
  fields: [
    { key: 'to', label: '对方的 WhatsApp 号码', type: 'text', required: true, placeholder: '带国家码，例如 8613800000000', help: 'Muse 直接填 muse（即 1807055946647697@bot）。也可以填完整 jid（xxx@s.whatsapp.net、xxx@lid），或到 设置 → WhatsApp →「最近的聊天」里点选' },
    { key: 'quietSec', label: '对方停几秒算说完', type: 'number', default: 8, help: '机器人常分几条发或边写边改，等它安静下来再收' },
    { ...TIMEOUT_FIELD, default: 300 },
  ],

  async chat({ config, messages, signal }) {
    const text = String(messages.at(-1)?.content ?? '').trim();
    const reply = await getWhatsApp().ask(config.to, text, {
      quietMs: (Number(config.quietSec) || 8) * 1000,
      signal,
    });
    return { text: reply, sessionId: 'chat' };
  },

  async listSessions({ config }) {
    const jid = toJid(config.to);
    if (!jid) return [];
    const wa = getWhatsApp();
    wa.watch(jid);
    const msgs = wa.history(config.to);
    return [{ id: 'chat', title: `WhatsApp 聊天：${config.to}`, cwd: '', updatedAt: msgs.at(-1)?.ts ?? null, messages: msgs.length }];
  },

  async readSession({ config }) {
    return getWhatsApp().history(config.to);
  },
};

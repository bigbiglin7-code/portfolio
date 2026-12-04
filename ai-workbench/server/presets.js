// “添加 agent”时可选的模板。加一个常用服务 = 在这里加一项。
// 模型名会随厂商更新而变，设置页里可以点“拉取模型列表”选最新的。
//
// 两条通道（见 docs/DESIGN.md「历史记录互通」）：
// - 日常：Claude / dsh / Antigravity / Muse 走软件本体，对话留在各自的历史里
// - 讨论：每一轮走各家 API（下面 discussOnly 的几个），不在软件里留会话；结束后只把结论发回软件本体

// 设置页里模型 / 推理强度的下拉选项（实测读到的；点「读取可选项」可以刷新）
const DSH_CHOICES = {
  model: [
    { value: '["deepseek-account","deepseek-flash"]', label: 'DeepSeek-V4.1-Flash' },
    { value: '["deepseek-account","deepseek-v4-pro"]', label: 'DeepSeek-V4-Pro（更强，复杂任务）' },
  ],
  effort: [{ value: 'off', label: 'Off' }, { value: 'low', label: 'Low' }, { value: 'high', label: 'High' }, { value: 'max', label: 'Max' }],
};
const AGY_CHOICES = {
  model: [
    { value: 'gemini-4-neon', label: 'Gemini 4 Neon' },
    { value: 'gemini-4-carbon', label: 'Gemini 4 Carbon' },
    { value: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen' },
    { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
    { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
    { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
    { value: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
    { value: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
  ],
  effort: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'Extra' }],
};

const CLAUDE_CODE_READONLY = [
  '-p',
  '--output-format', 'json',
  '--allowedTools', 'Read,Glob,Grep,WebSearch,WebFetch',
  '--disallowedTools', 'Edit,Write,NotebookEdit,Bash',
];

export const PRESETS = [
  // ---------- 软件本体（日常通道） ----------
  {
    id: 'claude-code', label: 'Claude Code + Remote Control', name: 'Claude', color: '#d97757',
    description: '写作、推理、长文分析、代码。讨论时用它自己（你的 Claude 订阅），不需要 API Key', type: 'claude-code', discussVia: '_self',
    config: { command: 'claude', tools: 'readonly', remoteControl: 'on', rcName: 'AI 工作台', timeoutSec: 600 },
  },
  {
    id: 'dsh-acp', label: 'DeepSeek Harness（ACP）', name: 'dsh', color: '#4d6bfe',
    description: 'DeepSeek Harness 本体：带工具、技能库和长期记忆。用桌面版登录的账号，不需要 API Key。注意：工作台新开的会话桌面版侧栏不显示（桌面版只列它自己建的），但桌面版建的会话工作台能接着聊。讨论时也用它自己', type: 'acp', discussVia: '_self',
    config: {
      command: 'D:\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd',
      args: ['--profile', 'acp'],
      model: '["deepseek-account","deepseek-flash"]', choices: DSH_CHOICES,
      permissions: 'readonly', historyFiles: 'dsh', timeoutSec: 900,
    },
  },
  {
    id: 'agy-acp', label: 'Antigravity CLI（ACP）', name: 'Antigravity', color: '#1a73e8',
    description: '谷歌 Antigravity，擅长多模态和检索。先在终端运行 agy acp --login 登录。讨论时用它自己（你的 Antigravity 账号），不需要 Gemini API Key', type: 'acp', discussVia: '_self',
    config: { command: 'agy', args: ['acp'], choices: AGY_CHOICES, permissions: 'readonly', historyFiles: 'acp', timeoutSec: 900 },
  },
  {
    id: 'agy-app', label: 'Antigravity App 的历史（ACP）', name: 'Antigravity App', color: '#1a73e8',
    description: '读写 Antigravity 桌面 App 的对话（agy acp --app-data-dir antigravity）。用之前先关掉 Antigravity App，两边同时写同一份数据可能冲突。讨论时用它自己：每一步的一次性会话存在命令行的数据里，App 里不会多出对话，只有结论写回 App 的对话', type: 'acp', discussVia: '_self',
    config: { command: 'agy', args: ['acp', '--app-data-dir', 'antigravity'], choices: AGY_CHOICES, permissions: 'readonly', historyFiles: 'acp', timeoutSec: 900 },
  },
  {
    id: 'muse-whatsapp', label: 'Muse（WhatsApp）', name: 'Muse', color: '#0866ff',
    description: 'Meta 的 Muse，通过你的 WhatsApp 对话（就是 WhatsApp 里的 Muse 聊天）。先到 设置 → WhatsApp 扫码。讨论时也走 WhatsApp：每一步都会真的在 Muse 聊天里发一条', type: 'whatsapp', discussVia: '_self',
    config: { to: 'muse', quietSec: 8, timeoutSec: 300 },
  },

  // ---------- 各家 API（讨论通道，默认不出现在发消息的勾选里） ----------
  {
    id: 'claude-api', label: 'Claude API', name: 'Claude API', color: '#d97757', discussOnly: true,
    description: '写作、推理、长文分析', type: 'anthropic',
    config: { model: 'claude-opus-5-5', maxTokens: 16000, priceIn: 4, priceOut: 20, timeoutSec: 300 },
  },
  {
    id: 'deepseek', label: 'DeepSeek API', name: 'DeepSeek API', color: '#4d6bfe', discussOnly: true,
    description: 'DeepSeek，中文、便宜', type: 'openai',
    config: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutSec: 300 },
  },
  {
    id: 'gemini', label: 'Gemini API', name: 'Gemini API', color: '#1a73e8', discussOnly: true,
    description: '谷歌 Gemini，擅长多模态和检索', type: 'openai',
    config: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', timeoutSec: 300 },
  },
  {
    id: 'meta-api', label: 'Meta Model API（Muse）', name: 'Muse API', color: '#0866ff', discussOnly: true,
    description: 'Meta Model API（Muse Spark）', type: 'openai',
    config: { baseUrl: 'https://api.meta.ai/v1', model: '', timeoutSec: 300 },
  },

  // ---------- 其他 ----------
  {
    id: 'muse-code', label: 'Muse Code 命令行（muse exec）', name: 'Muse Code', color: '#0866ff',
    description: 'Meta 的 agent 命令行', type: 'cli',
    // muse exec 是非交互模式；不加 --yolo，保留它自己的沙箱和审批
    config: { command: 'muse', args: ['exec', '{prompt}'], promptVia: 'arg', outputFormat: 'text', timeoutSec: 600 },
  },
  {
    id: 'claude-code-cli', label: 'Claude Code 一次性调用（不留会话）', name: 'Claude（一次性）', color: '#d97757',
    description: '每次都是新会话，把历史压成一段发过去', type: 'cli',
    config: { command: 'claude', args: CLAUDE_CODE_READONLY, promptVia: 'stdin', outputFormat: 'json', resultField: 'result', costField: 'total_cost_usd', timeoutSec: 600 },
  },
  {
    id: 'kimi', label: 'Kimi（月之暗面）', name: 'Kimi', color: '#111111',
    description: '长文本、中文', type: 'openai',
    config: { baseUrl: 'https://api.moonshot.cn/v1', model: '', timeoutSec: 300 },
  },
  {
    id: 'openai', label: 'OpenAI', name: 'ChatGPT', color: '#10a37f',
    description: '', type: 'openai',
    config: { baseUrl: 'https://api.openai.com/v1', model: '', timeoutSec: 300 },
  },
  { id: 'custom-acp', label: '自定义 ACP agent', name: '新 agent', color: '#888888', type: 'acp', config: { args: [], permissions: 'readonly', timeoutSec: 900 } },
  { id: 'custom-openai', label: '自定义 OpenAI 兼容服务', name: '新 agent', color: '#888888', type: 'openai', config: { timeoutSec: 300 } },
  { id: 'custom-cli', label: '自定义命令行程序', name: '新 agent', color: '#888888', type: 'cli', config: { promptVia: 'stdin', outputFormat: 'text', timeoutSec: 600 } },
  { id: 'mock', label: '测试用假 agent', name: '测试', color: '#9a9a9a', type: 'mock', config: { delayMs: 800 } },
];

// 第一次启动时建的 agent：四个软件本体 + 四个讨论用的 API。
// discussVia 指向的是下面这些 API agent 的 id（由名字生成：Claude API → claude-api）
export const DEFAULT_AGENT_PRESETS = ['claude-code', 'dsh-acp', 'agy-acp', 'muse-whatsapp', 'claude-api', 'deepseek', 'gemini', 'meta-api'];

// “添加 agent”时可选的模板。加一个常用服务 = 在这里加一项。
// 模型名会随厂商更新而变，设置页里可以点“拉取模型列表”选最新的。

const CLAUDE_CODE_READONLY = [
  '-p',
  '--output-format', 'json',
  '--allowedTools', 'Read,Glob,Grep,WebSearch,WebFetch',
  // 写文件统一走工作台审批（后续版本），所以这里先禁止它自己改文件、跑命令
  '--disallowedTools', 'Edit,Write,MultiEdit,NotebookEdit,Bash',
];

export const PRESETS = [
  {
    id: 'claude-code', label: 'Claude Code（软件本体）', name: 'Claude', color: '#d97757',
    description: '写作、推理、长文分析、代码', type: 'cli',
    config: { command: 'claude', args: CLAUDE_CODE_READONLY, promptVia: 'stdin', outputFormat: 'json', resultField: 'result', costField: 'total_cost_usd', timeoutSec: 600 },
  },
  {
    id: 'muse-code', label: 'Muse Code（软件本体）', name: 'Muse', color: '#0866ff',
    description: 'Meta 的 agent', type: 'cli',
    // muse exec 是非交互模式；不加 --yolo，保留它自己的沙箱和审批
    config: { command: 'muse', args: ['exec', '{prompt}'], promptVia: 'arg', outputFormat: 'text', timeoutSec: 600 },
  },
  {
    id: 'gemini', label: 'Gemini API（Antigravity 背后的模型）', name: 'Antigravity', color: '#1a73e8',
    description: '谷歌 Gemini，擅长多模态和检索', type: 'openai',
    config: { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-2.5-pro', timeoutSec: 300 },
  },
  {
    id: 'deepseek', label: 'DeepSeek API（dsh 背后的模型）', name: 'dsh', color: '#4d6bfe',
    description: 'DeepSeek，中文、便宜', type: 'openai',
    config: { baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat', timeoutSec: 300 },
  },
  {
    id: 'meta-api', label: 'Meta Muse API', name: 'Muse API', color: '#0866ff',
    description: 'Meta Model API（Muse Spark）', type: 'openai',
    config: { baseUrl: 'https://api.meta.ai/v1', model: '', timeoutSec: 300 },
  },
  {
    id: 'claude-api', label: 'Claude API', name: 'Claude API', color: '#d97757',
    description: '写作、推理、长文分析', type: 'anthropic',
    config: { model: 'claude-opus-5-5', maxTokens: 16000, priceIn: 4, priceOut: 20, timeoutSec: 300 },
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
  { id: 'custom-openai', label: '自定义 OpenAI 兼容服务', name: '新 agent', color: '#888888', type: 'openai', config: { timeoutSec: 300 } },
  { id: 'custom-cli', label: '自定义命令行程序', name: '新 agent', color: '#888888', type: 'cli', config: { promptVia: 'stdin', outputFormat: 'text', timeoutSec: 600 } },
  { id: 'mock', label: '测试用假 agent', name: '测试', color: '#9a9a9a', type: 'mock', config: { delayMs: 800 } },
];

// 第一次启动时的四个 agent
export const DEFAULT_AGENT_PRESETS = ['claude-code', 'muse-code', 'gemini', 'deepseek'];

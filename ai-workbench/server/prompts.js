// 所有发给 agent 的提示词集中在这里，方便调整

export function chatSystem(agent) {
  return [
    `你是 AI 工作台里的「${agent.name}」。用户在同一个界面里同时使用多个 AI，这条消息是用户点名发给你的。`,
    '默认用中文回答，除非用户用别的语言。回答直接、具体。',
    agent.persona ? `\n你的角色设定：\n${agent.persona}` : '',
  ].join('\n').trim();
}

// 软件本体新会话的开场说明：只在填了角色设定时才有
export function nativeSystem(agent) {
  return agent.persona ? `你的角色设定：\n${agent.persona}` : '';
}

// 软件本体自己参加讨论时附加：它有自己的工具
export const TOOLS_HINT = '需要时可以用你自己的工具（读本机文件、浏览文件夹、搜索、skill、MCP）去查证或取数据，再给出结论；用户提到的文件和文件夹请实际打开看，不要凭印象回答。讨论中只读不改，不要修改或删除文件。';

export function hostSystem(host) {
  return [
    `你是「${host.name}」，正在 AI 工作台里主持一场多位 AI 参与的讨论。`,
    '目标：给用户一份所有成员都认可、可以直接执行的方案。默认用中文。',
    host.persona ? `\n你的角色设定：\n${host.persona}` : '',
  ].join('\n').trim();
}

export function criticSystem(critic, host) {
  return [
    `你是「${critic.name}」，正在参加一场由「${host.name}」主持的讨论。`,
    '你的任务是认真审阅方案、指出真正重要的问题。不要为了反对而反对，也不要客套。默认用中文。',
    critic.persona ? `\n你的角色设定：\n${critic.persona}` : '',
  ].join('\n').trim();
}

function notesBlock(notes) {
  if (!notes?.length) return '';
  return `\n## 用户在讨论中的补充\n${notes.map((n) => `- ${n.text}`).join('\n')}\n`;
}

export function draftPrompt(task, notes) {
  return `## 用户的任务\n${task}\n${notesBlock(notes)}\n请给出一份完整的初稿方案，直接输出方案正文。`;
}

export function draftFromAnswersPrompt(task, answers, notes) {
  const body = answers.map((a) => `### ${a.name}\n${a.text}`).join('\n\n');
  return `## 用户的任务\n${task}\n${notesBlock(notes)}\n## 各位成员的独立回答\n${body}\n\n请综合以上回答的长处，整合成一份初稿方案，直接输出方案正文。`;
}

export const VERDICT_AGREE = '结论：同意';
export const VERDICT_OBJECT = '结论：有意见';

export function critiquePrompt(task, draft, round, notes) {
  return `## 用户的任务\n${task}\n${notesBlock(notes)}\n## 当前方案（第 ${round} 轮）\n${draft}\n\n请审阅这份方案。第一行必须是以下二选一：\n${VERDICT_AGREE}\n${VERDICT_OBJECT}\n\n如果有意见，接着用条目列出具体问题和修改建议（最多 5 条，只说重要的）。如果同意，用一句话说明理由。`;
}

function critiquesBlock(critiques) {
  return critiques
    .map((c) => `### ${c.name}（${c.verdict === 'agree' ? '同意' : '有意见'}）\n${c.text}`)
    .join('\n\n');
}

export function revisePrompt(task, draft, critiques, round, notes) {
  return `## 用户的任务\n${task}\n${notesBlock(notes)}\n## 你当前的方案\n${draft}\n\n## 成员意见（第 ${round} 轮）\n${critiquesBlock(critiques)}\n\n请根据意见修改方案：合理的吸收，不认同的可以保留原样。先输出完整的新版方案正文，最后加一个「## 本轮修改说明」小节，简要说明改了什么、哪些意见没采纳及原因。`;
}

export function finalPrompt(task, draft, critiques, notes) {
  return `## 用户的任务\n${task}\n${notesBlock(notes)}\n## 当前方案\n${draft}\n\n## 最后一轮成员意见\n${critiquesBlock(critiques)}\n\n讨论已到最大轮数。请输出最终方案：先给出完整的最终方案正文（吸收你认可的意见），然后加一个「## 仍有分歧」小节，列出成员之间没谈拢的点和各方观点；没有分歧就写「无」。`;
}

// 讨论结束后经日常通道发给每个参与者的一条：只带任务和最终方案，让它记住结论
export function memoPrompt(task, final) {
  return `【AI 工作台的讨论结论，请记住】\n刚才在 AI 工作台里，你和其他几个 AI 讨论了下面这个任务，得出了最终方案。以后聊到相关话题时以此为准。不用展开评论，回复「已记下」即可。\n\n## 任务\n${task}\n\n## 最终方案\n${final}`;
}

// 解析评审结论：agree / object / unknown
export function parseVerdict(text) {
  const head = String(text ?? '').split(/\r?\n/).slice(0, 3).join(' ');
  if (/结论\s*[:：]\s*\**\s*有意见/.test(head) || /\bOBJECT\b/i.test(head)) return 'object';
  if (/结论\s*[:：]\s*\**\s*同意/.test(head) || /\bAGREE\b/i.test(head)) return 'agree';
  return 'unknown';
}

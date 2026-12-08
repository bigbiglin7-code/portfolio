# AI 工作台：设计决定

这份文档记录了需求讨论里定下的决定，以及还没做的部分。

## 已定的决定

**运行方式**
- 程序装在 Windows 电脑上长期运行。手机通过 Tailscale 在任何地方都能打开，不直接暴露在公网上。
- 本机访问不用登录。其他设备第一次要用带令牌的链接，之后靠 cookie 记住。

**接入 agent**

v0.1 的接法（v0.2 改成下面「历史记录互通」里的方式）：

| 名字 | 接入方式 |
|---|---|
| Claude | 软件本体 Claude Code（命令行） |
| Muse | 软件本体 Muse Code（命令行 `muse exec`） |
| Antigravity | Gemini API |
| dsh | DeepSeek API |

- 每个 agent 都接在同一个插件口上，目前的类型：OpenAI 兼容 API、Claude API、ACP、Claude Code、WhatsApp、命令行（另有一个测试用假 agent）。
- 在设置页点几下就能增删 agent，不用改代码。

**发消息**
- 勾 1 个 agent 就是单发，勾多个就是并排对比（每个只答一次）。
- 「发起讨论」可选三种模式：主持 / 圆桌 / 分工，每次发起时选。
- 并排对比的结果可以一键升级成讨论，已有的回答直接当第 0 轮。
- 讨论会自动跑，全员同意或满 3 轮（可调 1–5）就停，你可以随时插话或叫停；最后的报告会列出还没谈拢的地方。

**记忆与数据**
- 工作台自己维护一份共享记录，按主题分（睡眠、训练、饮食……），所有 agent 都能读。
- 数据来源有先后：先读官方数据（Apple 健康等）；读不到时，你发文字或截图，AI 拆成数字给你确认后再存。
- 记录会自动画成图表。
- 支持定时任务（每天早上问睡眠、每周日出周报）。

**文件与权限**
- 能碰本地文件和网盘的同步文件夹；网盘直连以后作为插件再加。
- 读文件不受限制。改、删、移动文件都要你在审批卡片上点同意（手机上也能点）。
- 软件本体类 agent 只给读权限，写文件一律走工作台审批。

**花费**
- 每条回复和每次讨论都显示花费，不设上限。

## 历史记录互通（v0.2 决定）

目标：三件事都要。① agent 记得以前聊过的事，可以接着旧对话聊；② 在工作台里能看到各个软件里的旧记录；③ 两边互通：工作台里的对话回到原软件也能看到、能接着聊。原则是**各软件自己保存的历史是主记录**，工作台去读它、续它。

| Agent | 接入方式 | 历史 | 已知限制 |
|---|---|---|---|
| Claude | 本机 Claude Code，会话开启 Remote Control | 工作台的 Claude 对话出现在 Claude App 的 **Code 标签**（手机、电脑），能看能续 | 不在普通聊天列表；电脑要开着，而且要在电脑上开一个 Claude Code 窗口（见下面实测结果）。以前 claude.ai 普通聊天只能「导出数据」后导入工作台只读查看 |
| dsh | DeepSeek Harness 的 ACP 模式 `dsh --profile acp` | 默认与桌面版共用 `$DSH_HOME/sessions`；`session/list` 列出、`session/resume` 续聊 | 同一会话不能两边同时写；工作台新开的会话桌面版侧栏不显示（见下面实测结果） |
| Antigravity | Antigravity CLI 的 ACP 模式 `agy acp` | 命令行历史按文件夹存，`session/load` / `session/resume` 续聊 | 桌面版（App）与命令行历史分开：另用 `agy acp --app-data-dir antigravity` 直接接 App 的数据（要先关 App）。谷歌条款对第三方程序驱动 agy 的态度不明确，用户已知悉 |
| Muse | 用户自己的 WhatsApp，工作台作为「已关联设备」给 Muse 发消息 | 对话留在用户与 Muse 的 WhatsApp 聊天里 | 违反 WhatsApp 自动化条款，有封号风险，用户已选择接受；尽量少发消息。备选：Muse Connectors（让 Muse 读写工作台，只能 Muse 发起） |

**两条通道**
- 日常通道（保留历史）：单发、并排对比走各 agent 的原生会话。
- 讨论通道（不留历史）：讨论的每一轮走各家 API（Claude API、DeepSeek API、Gemini API、Meta Model API），不在软件里留会话。讨论结束后，只把「任务 + 最终方案」经日常通道发给每个参与者一条，让它们记住结论。
- 讨论也可以「用它自己」（`discussVia: '_self'`）：软件本体直接参加讨论，用它自己的登录 / 订阅，每一步开一个一次性会话（不进工作台对话对应的那个会话），结论照样写回。Claude、dsh、Antigravity 默认都这样（用户自己的 Claude 订阅 / dsh 桌面版账号 / Antigravity 账号，不需要另外计费的 API Key）。一次性会话：Claude Code 加 `--no-session-persistence` 不存盘；dsh 的不出现在桌面版侧栏；Antigravity 的存在 `~/.gemini/antigravity-cli`，App 读的是 `~/.gemini/antigravity`，所以 App 里看不到（实测）；工作台侧栏「Antigravity」的历史里能看到。Muse 也这样（用户选的）：走 WhatsApp，每一步把系统提示（角色、格式要求）和题目合成一条发到 Muse 聊天，回复照常收；同一个聊天一次只问一条，排队，回复不会串。代价是 Muse 聊天里会留下讨论内容，Muse 也会记得。接 App 数据的「Antigravity App」（带 `--app-data-dir`）也用它自己：讨论的一次性调用去掉 `--app-data-dir`，会话存进命令行的数据，App 里不多出对话；只有写回的结论进 App 里那个对话（写回前要关掉 App）。

- 模型和推理强度：Claude Code 用 `--model` / `--effort`（low～max）。ACP 的会话打开或新建时会返回 `configOptions`，按 category 找到 `model` 和 `thought_level` 那两项的 id（dsh 是 `model` / `reasoning_effort`，Antigravity 是 `model` / `thought_level`），每次开始前用 `session/set_config_option` 设。可选值实测（2026-12-04）：dsh 模型 DeepSeek-V4.1-Flash / V4-Pro，强度 off / low / high / max；Antigravity 模型 Gemini 4 Neon / Carbon / Hydrogen、Orchestrator 三种、Claude Opus / Sonnet 5.5，强度 low / medium / high / xhigh。设置页「读取可选项」只读打开最近的已有会话读这份列表，不发消息。
- Skill / MCP：Claude Code 的 skill 在只读参数下就能用（实测加载成功）；MCP 工具在 `-p` 模式下没放行就拒绝（不能弹窗），`--allowedTools` 不认 `mcp__*` 通配，要按服务器写 `mcp__<名字>`（空格、点换成下划线，实测 `mcp__claude_ai_Claude_Docs` 能放行）。设置「允许它用的 MCP」默认 `*`，用 `claude mcp list` 读出全部服务器名（缓存 10 分钟）。ACP 的 agent 用它们自己的 MCP，权限请求里 MCP 一般是 kind=other，新加的「只读 + MCP」档同意除 edit / delete / move / execute 以外的请求（dsh、Antigravity 上未实测）。
- 附件：`POST /api/uploads?name=` 请求体就是文件，存到 `data/uploads/<日期>/<8 位随机>-<文件名>`，消息只记 id（`server/attachments.js` 只认这个目录里真实存在的文件，防路径穿越）。`GET /api/files/<id>` 看文件：图片、PDF、纯文本内嵌显示，其余一律下载，加 `nosniff` 和 `CSP: sandbox`，网页类文件不会在工作台的地址下运行。软件本体和命令行拿本机路径（Claude Code 加 `--add-dir`），API 转成各家的内容块，WhatsApp 桥接加了 `send` 带 `file` 的图片 / 文件消息（whatsmeow `Upload`）。实测（2026-12-07）：Claude、dsh、Antigravity、Muse（WhatsApp 文件消息）都读到了附件里的暗号。讨论也带附件：`startDiscussion` 收 `files`，从并排对比升级时并上原消息的附件，存在 `d.files`；每一步都带（API 每次是新请求，必须带；本体只是一段路径）；WhatsApp 记得聊天里发过的文件，每个讨论只发一次，之后只写「附件前面已经发过了」。本体自己参加讨论时系统提示加 `P.TOOLS_HINT`（可以用自己的读文件、skill、MCP 查证，只读不改），免得它只凭印象评审；Muse 和 API 不加。实测（2026-12-07）：Claude 主持、dsh 评审，带一个 xlsx 附件跑了 2 轮。dsh 读了表格和客户文件夹，指出初稿的具体错误；Claude 也去翻了文件夹，最后两边结论都写回了。已知问题：Claude 只读时不能跑命令，打不开 xlsx、docx 这类二进制文件，只能靠别人读。后来按用户要求给 Claude 加了「全部放行」（`tools: 'all'` → `--permission-mode bypassPermissions`，不带 allow/deny 列表，交互窗口也不加 `--no-chrome`），用户自己的 Claude 已经切过去；实测能跑命令读出 xlsx 的单元格，和 dsh 读的一致。没选「先把 xlsx 转成文字」：用户担心复杂表格转换后错位。
- 网络：Node 的 fetch 默认不走代理，Muse API 曾因此 `fetch failed`（连 api.meta.ai 超时）。启动时调用 `http.setGlobalProxyFromEnv()`，按 `HTTPS_PROXY` / `NO_PROXY` 走。

**工作台里的对应关系**
- 一个工作台对话里，每个 agent 对应一个自己的原生会话（会话 id 记在工作台），只有发给它的消息和它的回答进这个会话。
- 侧栏新增「各 agent 的历史」：列出原生会话，点开查看，选「接着聊」就在工作台里续这个会话。

**新增的插件口**：「ACP」接入类型（标准 Agent Client Protocol，dsh、agy 共用，以后其他支持 ACP 的 agent 也能直接接）、「Claude Code + Remote Control」、「WhatsApp」。

**在用户电脑上实测的结果（2026-12-04）**

为了少在各软件里留测试对话，每项只发了用户同意的条数（第一轮：dsh 1 条，agy 2 条，WhatsApp 0 条；第二轮：agy App 1 条，Muse 2 条，Claude 1 条 + 用户在 App 里 1 条，dsh 0 条——被桌面版挡住了）。

1. **dsh 桌面版与 ACP 是否共用会话：部分成立。**
   - 已验证：ACP 模式和桌面版读写同一个 `~/.dsh/sessions`。`session/list` 能列出桌面版建的会话；工作台用 `session/resume` 接着桌面版的会话聊可以；工作台新开的会话也写进了这个目录。
   - 已验证（反方向不通）：**桌面版侧栏只显示它自己登记过的会话**。登记表在 `~/.dsh/storages/workspace.json`（每个工作区一个 `sessionIds` 列表），ACP 或命令行新建的会话不会登记，所以就算把对应文件夹加成工作区也看不到（实测加了 `D:\dsh-workspace` 后，侧栏只有一个「新会话」）。工作台不去改这个文件，因为桌面版运行时会覆盖它。
   - 已验证（第二轮，用户在桌面版新开了会话「问候」）：**桌面版开着时，工作台写不进它打开过的会话。** dsh 返回 `Internal error`，具体原因是 `session ... is already owned by an active write handle`；用户在桌面版切到别的会话后再试，还是一样——桌面版这次运行中打开过的会话会一直占着。所以「接着桌面版的会话聊」只在桌面版关着时可行。工作台现在把这个报错翻成人话（`acpErrorText`），其他 ACP 报错也会带上 `data.details`。
   - 已验证（第三轮）：桌面版关掉后，工作台接着「问候」发「工作台测试：请只回复「收到」」，16 秒回「收到」；用户再打开桌面版，在「问候」里看得到这一问一答。所以 dsh 的用法是：桌面版建会话 → 关掉桌面版 → 工作台接着聊 → 桌面版里也看得到。
   - 另外：新会话默认走 `deepseek-official`，要 API Key；要用桌面版登录的账号，得设置会话选项 `model=["deepseek-account","deepseek-flash"]`（预设里已经写好）。dsh 的 ACP 不支持 `session/load`，所以工作台直接读会话文件（zstd 压缩的 jsonl）来显示历史。
2. **agy acp：列表、续聊、读历史都可以；没有官方「导入」命令。**
   - 已验证：`session/new` → `session/list`（`agy` 命令行自己的列表里也看得到）→ `session/resume` 续聊 → `session/load` 读出完整历史。agy 1.5.23 装在 `D:\agy`。
   - App 旧对话：agy 没有导入命令，但 `agy acp --app-data-dir antigravity` 可以直接读写 App 的数据目录（`~/.gemini/antigravity`）。实测在 App 关闭时列出了 App 里的 32 个对话，并读出了内容。读的时候 agy 会在 App 目录里写一些缓存和日志（测试前已备份到 `D:\backup\antigravity-app-data-20261204`）。所以不复制数据，改成多一个预设「Antigravity App 的历史」直接接 App 的数据；用前要关掉 App。
   - 已验证（第二轮）：App 关着时，工作台用「Antigravity App」agent 续了 App 里的旧对话「ai-trio t-20261201-085703-96ro」，发「工作台测试：请只回复「收到」」，26 秒后回「收到」。
   - 用户确认：再打开 App，在这个对话里看到了这一问一答。
   - **项目**：App 的项目定义在 `~/.gemini/config/projects/<id>.json`（名字 + 文件夹），每个对话属于哪个项目记在 App 数据目录的 `conversation_summaries.db`（`project_id`）。**通过 ACP 新建的对话一律归到 `default-cli-project`（「CLI Project」）**：ACP 没有选项目的参数；试过环境变量 `ANTIGRAVITY_PROJECT_ID`、`agy acp --add-dir <项目文件夹>`、新建时把工作目录设成项目文件夹（实测新建了一个「工作台测试回复」，工作区是 `D:\个人`，项目仍是 CLI Project），都不行。`agy` 普通命令行有 `--project`，但它的数据在 `~/.gemini/antigravity-cli`，App 看不到。
   - App 里也不能把已有对话挪到别的项目（用户确认）。
   - 所以要把对话放进某个项目：先在 App 里那个项目下建对话，关掉 App，再到工作台「各 agent 的历史」里「接着聊」——接着聊不改项目。侧栏现在按项目分组显示 App 的对话（只读 `conversation_summaries.db`，子 agent 的对话不单独列）。没做「事后改 App 数据把对话挪进项目」，App 一升级就可能坏。
   - agy 返回的工作目录有时是 URL 形式（`/d%3A/...`），工作台会转回 `D:\...` 再显示和续聊。
3. **Claude Code + Remote Control：可以，但要开一个交互窗口。**（用户先处理了账号「on hold」的问题，之后实测，Claude Code 2.1.322）
   - 已验证：工作台用 `claude -p --output-format json`（新会话）和 `--resume <id>`（续聊）对话正常，会话列表、读历史都可以。
   - 已验证（不通）：`-p` 模式会忽略 `--remote-control`，调试日志里是 `remote=false nonInteractive=true`。`claude remote-control --session-id <id>` 只认 Remote Control 服务器的会话号，不认本机会话。
   - 已验证（可以）：`claude --resume <id> --remote-control <名字>` 交互模式会带着全部历史启动 Remote Control，用户确认在 Claude App 的 Code 标签里看得到这个会话。
   - 所以做法是：日常仍用 `-p`；对话顶栏和历史预览里有「在 Claude App 里接着聊」按钮，点了在电脑上开一个这样的窗口（用 `Start-Process`，这样窗口有真正的控制台）。窗口开着时，工作台拒绝往这个会话里发，避免两边同时写；关掉窗口后，工作台接着聊时 Claude 记得窗口里聊过的内容，但工作台的对话页不会显示那几条。
   - 窗口沿用只读设置（禁止改文件、跑命令，并加 `--no-chrome`），而且会去掉从 Claude Code 继承的 `CLAUDE_CODE_CHILD_SESSION` 等环境变量，否则会话记录不会保存。
   - 已验证（第二轮，整圈通）：开窗口 → 用户在手机 Claude App 的 Code 标签里对这个会话发「记住暗号：蓝鲸」→ 关窗口 → 工作台 `--resume` 问「刚才让你记住的暗号是什么？」→ 6 秒后答「蓝鲸」。
   - 踩到的坑：① 第一次开窗口时网络不稳（调试日志里全是 `Socket is closed`），会话没注册上，App 列表里找不到；重开一次就好。② 同一个本机会话第二次开窗口时，Claude Code 会接回上次的 Remote Control 会话（日志 `Reattaching to session cse_...`），App 里显示的还是**第一次的名字**，不是这次按钮传的标题。③ 用户以为关了窗口，其实那个控制台窗口还开着（进程还在发心跳）；窗口开着时工作台会拒绝往这个会话里发，所以不会两边同时写，但用户可能不知道为什么发不出去。
   - 排查用：手动开窗口时加 `--debug-file <路径>`，看 `[remote-bridge]` / `[bridge:repl]` 的状态（`state=connected` 才算连上）。
4. **WhatsApp：从工作台给 Muse 发消息、收回复，已验证（2026-12-04）。**
   - 先用 Node 的 Baileys 7.0.1 做了关联设备（扫码成功），但发现 WhatsApp 里的 Muse 是官方机器人 `1807055946647697@bot`（显示名「Meta AI」，whatsmeow 里叫 MuseJID / hatch），没有手机号。它的回复是边写边改的一串消息（`<bot edit="first|inner|full|last">`，`<meta target_id>` 指向一个根消息），用 `msmsg` 加密；Baileys 直接丢弃 `msmsg`，发给它还要多套一层「WASA」加密，Baileys 也不支持。
   - 所以改成 Go 的 whatsmeow（原生支持这两层加密）：`tools/wa-bridge` 是一个小程序，标准输入收命令（`send` / `logout`），标准输出一行一个 JSON 事件（`qr` / `paired` / `connected` / `message` / `result` / `logged_out`……）。登录信息存 `data/whatsapp/wa.db`（纯 Go 的 SQLite，不用 C 编译器）。`server/whatsapp.js` 负责起这个程序、断了就重启，对外接口没变。
   - 发给 Muse 要的「WASA 根密钥」是扫码关联后手机通过 app state 同步过来的（`whatsmeow_chat_settings.wasa_root_secret_id`），不用另外操作。
   - Muse 现在的回复格式：`richResponseMessage.unifiedResponse.data` 是 base64 的 JSON，正文在 `sections[].view_model.primitive.text`（`GenAIMarkdownTextUXPrimitive`，Markdown）。后续每一稿是 `protocolMessage`（`MESSAGE_EDIT`，`key.ID` 指向第一稿），工作台按第一稿的 id 整段替换，收到 `last` / `full` 就算说完。中间夹着的 `AI_METADATA_OPERATION`（「正在输入」之类的状态）没有文字，忽略。
   - 实测：工作台发「你好，这是工作台的测试消息，请回一句话」，Muse 约 4 秒回「收到，工作台连通正常，我在。」，侧栏「各 agent 的历史」里看得到这两条。（第一次解析不出富文本格式，当时那条回答显示失败，修好后从日志补进了记录。）
   - 踩过的坑：① 国内直连不通，要走代理（默认 `HTTPS_PROXY`，`WHATSAPP_PROXY` 单独指定，`off` 不用）；② 客户端版本号太旧时手机扫码提示「检查网络并重试」，所以连接前先取网页版的最新版本号（whatsmeow `GetLatestVersion`）；③ 扫码成功后 WhatsApp 会让客户端断开重连一次，代理一抖这次重连就失败，whatsmeow 不再重试——桥接程序加了看门狗，已关联但没连上时每 15 秒重连。
   - 已验证（第二轮）：长回复。问「分三部分介绍香港天星小轮」，Muse 26 秒回了约 450 字、三段，工作台显示完整；它用 WhatsApp 的 `*粗体*` 写小标题，工作台照原样显示星号。
   - 未验证：Muse 回图片、旧式多段（`submessages`）回复；用户从手机给 Muse 发的消息会出现在侧栏历史里（桥接程序收得到，`fromMe`），但不会出现在工作台的对话页。
   - 「最近的聊天」：设置 → WhatsApp 里列出最近有消息往来的聊天（名字 + 前 40 个字，存 `data/whatsapp/chats.json`），给其他没有号码的认证账号用；Muse 直接填 `muse`。
   - 排查用：`WHATSAPP_DEBUG=1` 把桥接程序的日志和收到的消息写进 `data/whatsapp/debug.log`（有消息内容和密钥材料，用完删掉）。

**v0.2 已实现**
- [x] 「ACP」接入类型：dsh、agy 共用；会话选项、权限策略（默认只读：读文件、搜索放行，改文件、跑命令拒绝）、会话丢了自动新开
- [x] 「Claude Code」接入类型：会话续接、只读工具、「在 Claude App 里接着聊」（Remote Control 窗口）；历史从 `~/.claude/projects` 读
- [x] 「WhatsApp」接入类型和设置页的扫码登录
- [x] 一个工作台对话里每个原生 agent 对应自己的会话；同一个 agent 正在回答时不会并发再发一条
- [x] 侧栏「各 agent 的历史」：列出原生会话、只读预览、「接着聊」
- [x] 讨论走各家 API（agent 设置里的「讨论时用」），结束后可选把「任务 + 最终方案」发回每个参与的软件本体
- [x] 第一次启动建 8 个 agent：4 个软件本体 + 4 个讨论用 API

## 第一版（v0.1，本次完成）

- [x] 单发、并排对比、采纳、重试、停止
- [x] 主持模式讨论：初稿 → 评审 → 修改 → … → 最终版 / 仍有分歧
- [x] 圆桌模式（v0.2）：主持人先说、成员轮流发言（每人看得到前面所有发言）→ 第 2 轮起先表态，一轮全员同意就停 → 主持人总结，附「仍有分歧」
- [x] 分工模式（v0.2）：主持人拆任务，在「## 分工」小节按 `- 【名字】：内容` 分给成员（参考「擅长什么」，自己也可以分）→ 分到的人同时写 → 主持人合并成初稿 → 照主持模式评审、修改。主持人没按格式写时，每个成员各自按分工方案找自己那部分
- [x] 讨论中插话、停止；并排对比一键升级为讨论
- [x] 设置页：增删改 agent、排序、启用/停用、模板、测试连接、拉取模型列表
- [x] 适配器：OpenAI 兼容、Claude API、命令行、测试用假 agent
- [x] 花费 / token 显示
- [x] 手机布局、访问令牌、实时推送（多设备同时打开会同步）
- [x] 每个 agent 的「角色设定」和「擅长什么」字段（为分工模式和自动推荐做准备）

## 后续版本

按建议顺序：

1. **自动推荐发给谁**：根据「擅长什么」和消息内容，用一个便宜的模型预选 agent，你可以改。
2. **共享记录**：新增「记录」数据表和工具（记一条、查询、汇总），所有 agent 都能调用；文字或截图拆成数字后先给你确认。
3. **文件工具与审批卡片**：给 API 类 agent 提供读写文件工具；写操作在界面和手机上弹审批卡片。届时 Claude Code 写文件也改走这里（通过 `--permission-prompt-tool` 接到工作台）。
4. **记录可视化**：睡眠、训练趋势图和周对比。
5. **定时任务**：早上的睡眠提问、周日的周报。
6. **Apple 健康数据**：先验证 Muse Code 能不能读到；读不到就用 iPhone「快捷指令」每天把数据推到工作台的接口。
7. **网盘直连插件**（OneDrive、Google Drive）：用户给权限后再做。

## 待验证

- `muse exec` 的确切参数，以及能否从标准输入读取消息、能否输出 JSON。目前默认把消息放在参数里，以纯文本读取输出；在 Windows 上长消息里的换行会被替换成空格。
- Gemini 默认模型名 `gemini-2.5-pro` 可能已不是最新，用设置页的「拉取模型列表」选。
- Antigravity 的命令行（`agy -p`）可以作为「命令行」类型加入，但谷歌条款对第三方程序调用的态度不明确，v0.1 默认用 Gemini API；现在讨论默认走 `agy acp` 本体（用户自己的账号）。

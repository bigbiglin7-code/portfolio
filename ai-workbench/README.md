# AI 工作台

把 Claude、Antigravity、Muse、dsh 放在同一个界面里：一个输入框，你自己选发给谁。

- **单发**：勾 1 个 agent
- **并排对比**：勾多个，每人回答一次，左右并排，点「采纳」选一个
- **讨论**，三种方式，发起时选：
  - **主持**：一个主持人出方案，其他人提意见，最多 N 轮；全员同意或到轮数上限就停，最后列出仍有分歧的点。
  - **圆桌**：主持人先说，成员按顺序轮流发言，每人都看得到前面所有发言；第 2 轮起先表态，一轮里全员同意就停，最后主持人总结。
  - **分工**：主持人把任务拆开、按「擅长什么」分给成员（自己也可以分），大家同时写自己那部分，主持人合并后再照主持模式评审、修改。

  三种都可以随时插话、停止
- 并排对比的结果可以一键「让他们讨论一下」，已有回答直接当第 0 轮，不浪费
- **接软件本体，历史互通**：Claude Code、DeepSeek Harness（dsh）、Antigravity 通过它们自己的程序对话，对话留在各自的历史里；侧栏「各 agent 的历史」能看到它们的旧会话，点「接着聊」就在工作台里续
- **讨论用你自己的订阅**：Claude、dsh、Antigravity 讨论时直接用软件本体（一次性会话），Muse 走你的 WhatsApp；结束后可以只把「任务 + 最终方案」发回给每个软件本体，让它们记住结论
- 设置页里点几下就能增删 agent，不用改代码
- 每条回复显示花费（填了单价的才算钱，没填显示 token 数）
- 手机通过 Tailscale 在任何地方都能用

设计决定和后续计划见 [docs/DESIGN.md](docs/DESIGN.md)。

---

## 在 Windows 上安装

1. 安装 [Node.js](https://nodejs.org)（22.15 或更新；读 dsh 的会话文件要用到新版自带的 zstd 解压）
2. 把这个文件夹放到电脑上，比如 `D:\ai-workbench`
3. 双击 **`start.bat`**。第一次会自动安装依赖，然后浏览器打开 `http://localhost:8787`
4. Windows 防火墙问是否允许 Node.js 访问网络时，勾「专用网络」并允许（手机访问需要）

工作台已经在运行时再双击 `start.bat`，只会打开浏览器。桌面快捷方式：右键 `start.bat` → 发送到 → 桌面，图标可以选 `tools\workbench.ico`；在快捷方式的属性里还能设一个快捷键。

要开机自动启动：把 `start.bat` 的快捷方式放进 `shell:startup` 文件夹（Win+R 输入 `shell:startup`）。

## 配置 agent

打开工作台 → 左下角 **⚙ 设置**。第一次启动已经建好 8 个：4 个软件本体（日常聊天用，留历史）+ 4 个 API（讨论用，默认不出现在发消息的勾选里）。

| 名字 | 接入方式 | 你要做的 |
|---|---|---|
| Claude | Claude Code（`claude -p`，会话可续），可一键转到 Claude App 里接着聊 | 装好 Claude Code 并登录（命令行里能运行 `claude`）。**工作目录**填你想让它读的文件夹 |
| dsh | DeepSeek Harness 的 ACP 模式（`dsh.cmd --profile acp`） | 装好 DeepSeek Harness 桌面版并登录。预设的命令路径是 `D:\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`，装在别处就改一下 |
| Antigravity | Antigravity CLI 的 ACP 模式（`agy acp`） | 装好 Antigravity CLI（`agy`），在终端里运行一次 `agy acp --login` 用谷歌账号登录 |
| Muse | 你自己的 WhatsApp（工作台当「已关联设备」，通过 `tools/wa-bridge` 小程序连接） | 先编译一次桥接程序（见下面「WhatsApp 桥接程序」），再到 设置 → **WhatsApp** → 用手机 WhatsApp 扫码。Muse 的对象已经填好 `muse` |
| Claude API / DeepSeek API / Gemini API / Muse API | 各家 API（讨论用） | 要用哪个就申请哪个的 API Key 填进去（默认都用本体讨论，不需要；只有改成走 API 的才要）；点「拉取模型列表」选最新的模型 |

每个都可以点 **测试连接** 确认能用。每个软件本体 agent 的设置里有「讨论时用」，指向它讨论时换用的 API agent，或者选「用它自己」：直接用软件本体（它自己的登录 / 订阅），每一步开一个一次性会话。**Claude、dsh、Antigravity 默认都用它自己**，讨论不需要它们的 API Key（Claude 的一次性会话不存盘，不会刷屏 `claude --resume`）。Muse 讨论时也走 WhatsApp：每一步（连同角色和格式要求）都会真的在你和 Muse 的聊天里发一条，Muse 也会记得这些内容；不想这样就在 Muse 的设置里改成走 Muse API，或者讨论时不选它。

**模型和推理强度**：Claude、dsh、Antigravity 的设置里各有「模型」「推理强度」两个下拉框，选「默认」就按软件自己的设置。dsh 和 Antigravity 的可选项已经填好了（实测读到的）；软件更新后点「读取可选项」刷新，它会只读打开一个已有会话读出来，不发消息。用订阅登录时，选更强的模型、更高的推理强度消耗的是订阅额度。

**Skill 和 MCP**：
- Claude：`~/.claude/skills` 里的 skill 直接能用。MCP 看设置里的「允许它用的 MCP」，默认 `*` = Claude Code 里装的全部（`claude mcp list` 能看到）。工作台在后台调用它，不能弹窗问你，所以放行的 MCP 的所有工具都直接执行，包括 claude.ai Microsoft 365 这种能发邮件、改文档的；不想放行就把 `*` 换成想要的服务器名。
- dsh、Antigravity：用它们自己装的 skill 和 MCP。权限默认「只读 + MCP 等其他工具」：改文件、删文件、跑命令仍然拒绝，其余（MCP 一般报成「其他」）同意。
- Muse：走 WhatsApp，没有。
- 讨论时：用「它自己」参加讨论的 Claude、dsh、Antigravity 也能用这些工具，工作台会在提示里告诉它们「需要时自己去读文件、查资料」，权限和平时一样；走 API 代答的没有工具。

**附件**：输入框左边的 📎 选文件，也可以把文件拖进输入框，或者直接粘贴截图（单个文件最大 200 MB）。文件存在 `data/uploads`。各 agent 的拿法：
- Claude、dsh、Antigravity：消息后面附上文件在本机的路径，它们自己用读文件工具读（Claude 会自动加上附件所在的文件夹）
- 各家 API：图片直接发；文字类文件（txt、md、csv、json、代码……）把内容放进消息；PDF 只有 Claude API 能直接收；其余只告诉它有这个文件
- Muse：通过 WhatsApp 发图片或文件，文字当说明跟在最后一个附件上
- 讨论也能带附件：「发起讨论」对话框里点 📎 添加（输入框里已经加好的会一起带上）；从并排对比「让他们讨论一下」时，原消息的附件自动带上。每一步都带给它（Muse 只在第一次发，后面它自己记得）

**代理**：各家 API 的请求按环境变量 `HTTPS_PROXY` / `NO_PROXY` 走代理（需要 Node 24 以上）。在国内用 Claude API、Gemini API、Muse API 都要设代理；设好后重启工作台。

想加别的（Kimi、ChatGPT、其他支持 ACP 的 agent、自己写的程序……）：设置页左下选模板 → 添加 → 保存。

### 各软件的历史怎么互通

- **dsh**：工作台和桌面版共用 `~/.dsh/sessions`。桌面版建的会话，工作台能列出来、能接着聊；但**工作台新开的会话，桌面版侧栏看不到**（桌面版只列它自己建的会话）。想两边都看到，就在桌面版先开好会话，再到工作台「各 agent 的历史」里点「接着聊」。**注意：工作台往桌面版的会话里发消息时，要先关掉桌面版**——桌面版开着时会一直占着它打开过的会话（切到别的会话也不放），工作台会提示发不进去。
- **Antigravity**：`agy` 命令行的历史和 Antigravity App 是分开的。要看、要续 App 里的对话，在设置页用模板「Antigravity App 的历史」加一个 agent（`agy acp --app-data-dir antigravity`）。**用之前先关掉 Antigravity App**，两边同时写可能冲突。侧栏里 App 的对话按项目分组。工作台新建的对话会归到 App 的「CLI Project」（agy 不支持新建时选项目）；想放进某个项目，就先在 App 里那个项目下建好对话，再到工作台「接着聊」，项目不会变。它也能参加讨论（用它自己，不走 API）：讨论过程不进 App，只有结论写回 App 里的对话，所以讨论前也要关掉 App。
- **Claude**：对话在 `~/.claude/projects` 里，终端里 `claude --resume` 能接上。想在手机或 Claude App 里接着聊：点对话顶栏（或历史预览里）的 **在 Claude App 里接着聊**，电脑上会开一个 Claude Code 窗口，这个会话就出现在 Claude App 的 **Code 标签**里。窗口开着时工作台暂停往这个会话里发，聊完关掉窗口就行。需要 claude.ai 的订阅账号登录 Claude Code。
- **Muse**：对话就在你和 Muse 的 WhatsApp 聊天里，手机上也看得到。注意：用程序登录 WhatsApp 违反它的条款，有封号风险，尽量少发。
  - 工作台等 Muse 安静几秒（设置里「对方停几秒算说完」，默认 8 秒）就当它说完了。Muse 常先回一句「我去查一下」，过一两分钟才发正文：这种晚到的消息会接在那条回答后面。你在手机上直接跟 Muse 聊的，也会同步进最近一个跟 Muse 聊的工作台对话（标「📱 在手机上发的」）。讨论里用到 Muse 之后晚到的不会塞进去。

### WhatsApp 桥接程序

WhatsApp 里的 Muse 是官方机器人，发给它、收它的回复都多一层加密，只有 Go 的 [whatsmeow](https://github.com/tulir/whatsmeow) 库支持，所以工作台通过一个 Go 写的小程序连 WhatsApp。第一次用要编译一次：

1. 装 [Go](https://go.dev/dl/)（1.26 或更新；可以下载 zip 解压到 `D:\Go`，不用安装）
2. 在 `tools\wa-bridge` 文件夹里运行（依赖和缓存放 D 盘）：

```powershell
$env:GOPATH='D:\Go\gopath'; $env:GOCACHE='D:\Go\cache'; D:\Go\bin\go.exe build -o wa-bridge.exe .
```

得到 `tools\wa-bridge\wa-bridge.exe`，工作台会自动用它（放在别处就设环境变量 `WHATSAPP_BRIDGE`）。国内要开代理，默认用 `HTTPS_PROXY`。

### 关于文件权限

- 软件本体类 agent 默认**只读**：能读文件、搜索、上网，不能改文件、不能跑命令（ACP 类在设置里「它要做的操作」可以改）。
- 只读的 Claude 打不开 xlsx、docx 这类要跑程序才能读的文件。Claude 的「权限」可以选**全部放行**：能跑命令（就能读这些文件），也能改文件、删文件，而且都不会先问你，因为工作台在后台调用它，没法弹窗。讨论时会提示它只读不改，但这不是硬限制。想收回就改回「只读」。改文件的能力会在下一版通过「工作台审批卡片」统一提供。

### 关于花费

- API 类 agent：在设置里填「输入/输出单价（美元/百万 token）」后才会显示金额，否则显示 token 数。价格以各家官网为准。
- Claude Code 自己会报告花费，直接显示；如果你用的是订阅登录，这个数字是按量折算的参考值，不是实际扣费。

## 手机访问（Tailscale）

1. 电脑和手机都装 [Tailscale](https://tailscale.com)，用同一个账号登录
2. 工作台 → 设置 → **手机访问**，复制「Tailscale」那条链接，在手机浏览器打开
3. 第一次打开后会记住登录，之后直接访问 `http://电脑的Tailscale地址:8787` 即可。可以「添加到主屏幕」当 App 用

链接里带着访问令牌，不要发给别人。要换令牌：删掉 `data/config.json` 后重启工作台。

## 数据存在哪

全部在本机 `data/` 文件夹（已加入 `.gitignore`，不会被提交）：

- `data/agents.json`：agent 设置，**包含 API Key**
- `data/conversations/`：对话记录，每个对话一个文件
- `data/config.json`：手机访问令牌
- `data/whatsapp/`：WhatsApp 的登录信息（`wa.db`）和收发记录（相当于你的 WhatsApp 登录，不要给别人）

备份就是复制这个文件夹。

## 开发

```bash
npm install
```

```bash
npm start
```

```bash
npm test
```

环境变量：`PORT`（默认 8787）、`HOST`（默认 0.0.0.0）、`WORKBENCH_DATA`（数据目录）、`WHATSAPP_PROXY`（WhatsApp 走的代理，默认用 `HTTPS_PROXY`；国内直连不通，要开代理）、`WHATSAPP_BRIDGE`（桥接程序的位置）、`WHATSAPP_DEBUG=1`（WhatsApp 详细日志写进 `data/whatsapp/debug.log`，里面有消息内容，排查完删掉）。

### 加一种新的接入方式

在 `server/adapters/` 新建一个文件，导出 `{ type, label, description, fields, chat(), listModels?() }`，然后在 `server/adapters/index.js` 里加一行。设置页会根据 `fields` 自动生成表单。参考 `mock.js`（最简单）和 `openai.js`。

软件本体类再加 `native: true`，`chat()` 收到 `session`（上次的 `{ sessionId, cwd }`）、返回新的 `sessionId`；要在侧栏显示历史就再实现 `listSessions()` 和 `readSession()`。参考 `acp.js`。

### 加一个常用服务的模板

在 `server/presets.js` 的 `PRESETS` 里加一项。

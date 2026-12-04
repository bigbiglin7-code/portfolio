# AI 工作台

把 Claude、Antigravity、Muse、dsh 放在同一个界面里：一个输入框，你自己选发给谁。

- **单发**：勾 1 个 agent
- **并排对比**：勾多个，每人回答一次，左右并排，点「采纳」选一个
- **讨论（主持模式）**：一个主持人出方案，其他人提意见，最多 N 轮；全员同意或到轮数上限就停，最后列出仍有分歧的点。可以随时插话、停止
- 并排对比的结果可以一键「让他们讨论一下」，已有回答直接当第 0 轮，不浪费
- 设置页里点几下就能增删 agent，不用改代码
- 每条回复显示花费（填了单价的才算钱，没填显示 token 数）
- 手机通过 Tailscale 在任何地方都能用

设计决定和后续计划见 [docs/DESIGN.md](docs/DESIGN.md)。

---

## 在 Windows 上安装

1. 安装 [Node.js](https://nodejs.org)（选 LTS 版本，22 或更新）
2. 把这个文件夹放到电脑上，比如 `D:\ai-workbench`
3. 双击 **`start.bat`**。第一次会自动安装依赖，然后浏览器打开 `http://localhost:8787`
4. Windows 防火墙问是否允许 Node.js 访问网络时，勾「专用网络」并允许（手机访问需要）

要开机自动启动：把 `start.bat` 的快捷方式放进 `shell:startup` 文件夹（Win+R 输入 `shell:startup`）。

## 配置四个 agent

打开工作台 → 左下角 **⚙ 设置**。第一次启动已经建好四个：

| 名字 | 接入方式 | 你要做的 |
|---|---|---|
| Claude | 命令行，调用电脑上的 Claude Code | 确认装好 Claude Code 并登录过（命令行里能运行 `claude`）。**工作目录**填你想让它读的文件夹 |
| Muse | 命令行，调用 Muse Code（`muse exec`） | 确认装好 Muse Code，并按 Meta 的说明设置好 `META_API_KEY` 环境变量。先在命令行里跑一次 `muse exec --help`，确认参数和这里一致 |
| Antigravity | Gemini API | 到 Google AI Studio 申请 API Key 填进去；点「拉取模型列表」选最新的 Gemini 模型 |
| dsh | DeepSeek API | 到 DeepSeek 开放平台申请 API Key 填进去 |

每个都可以点 **测试连接** 确认能用。

想加别的（Kimi、ChatGPT、Claude API、自己写的程序……）：设置页左下选模板 → 添加 → 填 Key → 保存。

### 关于文件权限

- Claude Code 被限制为**只读**：能读文件、搜索、上网，不能改文件、不能跑命令。改文件的能力会在下一版通过「工作台审批卡片」统一提供。
- Muse Code 没加 `--yolo`，保留它自己的沙箱和审批。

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

环境变量：`PORT`（默认 8787）、`HOST`（默认 0.0.0.0）、`WORKBENCH_DATA`（数据目录）。

### 加一种新的接入方式

在 `server/adapters/` 新建一个文件，导出 `{ type, label, description, fields, chat(), listModels?() }`，然后在 `server/adapters/index.js` 里加一行。设置页会根据 `fields` 自动生成表单。参考 `mock.js`（最简单）和 `openai.js`。

### 加一个常用服务的模板

在 `server/presets.js` 的 `PRESETS` 里加一项。

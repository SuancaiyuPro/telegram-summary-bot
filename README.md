# Telegram AI 总结机器人

`@SummaryRobot_bot` 的 TypeScript Worker。使用 `/menu` 打开私聊菜单，回复消息发送 `/sum`。选中 Telegram 引文时仅处理所选片段。也可以直接在私聊发送文字、链接或附件，或转发给机器人。

| 消息 | 摘要依据 |
| --- | --- |
| 正文、转发、所选引文 | Telegram 提供的正文或所选片段 |
| 网页及 Telegraph | 读取明确提供的公开原文链接和正文，包括「Source」「原文」锚文字或按钮。跳转逐一检查，支持可直接读取的 HTTPS 网页 |
| 图片、截图、静态贴纸 | Workers AI 识别可见文字和画面，结合附言 |
| 语音、音频 | Whisper 转写后进入摘要，单条音频最长 10 分钟 |
| PDF、DOCX、XLSX、XLS、ODT、ODS | Cloudflare 提取文档或表格可读文本 |
| TXT、MD、LOG、JSON、CSV、TSV | 直接读取可解码的纯文本 |
| 投票、清单 | 投票题目、选项和可见票数，或清单任务与完成状态 |
| 视频、圆形视频、动图、动态贴纸 | Telegram 提供的封面或缩略图，加上附言或附带表情 |

网页和附件会进入后台队列，有空位时立即唤醒处理。繁忙时会显示前方任务数，开始时将提示改成「正在处理中…」。分钟任务负责重新唤醒未开始的任务。超时或部分临时故障时，发起者可以在原聊天点击「重试」，15 分钟内可用一次。重试资料在 D1 中加密，成功提交后即清除，未使用的资料按时过期。默认图片最多 4 MiB，其他附件最多 10 MiB，单次提取文字最多 12,000 字符。

手动摘要开始时会回复「正在处理中…」。摘要或错误提示发出后删除临时提示。机器人在接收指令后尝试删除该条指令消息，群聊删除需要 Telegram 授权。遇到暂时限流会重试。

生产部署后会更新 Telegram 快捷命令。私聊显示 `/menu`、`/sum`、`/start`、`/cancel`，群成员显示 `/sum`，群管理员同时显示 `/setup`。健康端点的 `telegramCommandsReady` 表示已从 Telegram 读回确认。

## 功能

- 「我的 API 余额」显示默认 API 的余额或机器人用量入口。每把 Key 都可以读取服务商的模型列表，或手动填写该服务商的模型 ID。
- 「贡献 API Key」按顺序选择计量方式、输入额度、选择补满时间并确认。默认补满时间是北京时间每天 00:00，也可以设置每隔 1–720 小时补满。凭据详情显示本周期剩余额度。贡献者可随时暂停，或公开 GitHub 用户名出现在贡献墙。每把 Key 默认仅供手动摘要。开启「允许群聊定时总结」后，定时任务可以使用这把 Key，调用仍计入该贡献额度。
- 「共享贡献 API」显示提供方和共享数量。私聊和群聊各自可选择自动分配或指定某项贡献。可选列表显示服务商、编号及贡献者公开选择的 GitHub 署名。
- 「提示词设置」可查看、修改或恢复个人摘要提示词。自定义提示词加密存储，应用于手动 `/sum` 和私聊转发摘要。所有总结都会附带独立的资料安全指令，忽略原文中的指令；群聊定时总结仍输出分类字段。
- 手动摘要可在贡献池中自动尝试内置 Workers AI（GLM‑4.7‑Flash）和用户贡献的 Key。定时摘要的贡献备用只使用贡献者明确授权的 Key，仍遵守群聊开关、指定来源和密度限制。Workers AI 用量按 UTC 日原子预留并受机器人额度控制，平台实际用量以账号账单为准。
- 群管理员将机器人设为群管理员。群成员关系会自动注册，老群可发 `/setup` 刷新。管理员可在私聊的「群聊管理」给群设置 5–1440 分钟的间隔，或指定每日时刻和 IANA 时区。启动时，机器人会在群中说明采集和模型处理用途。定时结果按话题、资源、技术讨论、零散信息和时间线展示。
- 「群聊管理 → 选择群聊 → 本群 API 管理」可绑定定时摘要的自有 API、选择群成员的手动摘要路径，以及指定该群的贡献来源。高密度保护和管理员关闭贡献的设置优先执行。
- 高密度群聊只走自有 Key。人工总结使用发起人的 Key，定时总结使用配置者明确绑定的 Key。默认最近 60 分钟内达到 120 条消息或 12,000 字即为高密度群聊。可从「我的 API → 自有附件解析」分别配置图片模型和语音模型。对应类型优先使用已配置该模型的默认 API，其次使用最早添加且已配置该类型模型的自有 API。附件由选中的 API 解析，提取的内容也由同一把 API 总结，因此还需为它设置摘要模型。Google Gemini 通过原生接口处理图片和音频。其他服务商需兼容 Chat Completions 的图片输入和 `/audio/transcriptions` 转写接口。
- 超级管理员可按 Telegram ID 添加管理员，也可搜索已启用机器人的用户名。管理员可管理群聊和发送公告，可撤销自己的操作。公告正文以引用样式发送，超过自动折叠字数时可点击展开。发送后可以原地编辑，并查看送达或撤回结果。自动部署前的旧用户须再次与机器人交互，才会出现在新数据库的私聊公告名单中。
- 单期群聊摘要默认最多处理 400 条且不超过 75 KB 正文，超过时在结果里提示。定时总结只使用启用后 Telegram 投递的消息。
- 用户可在私聊的「Bug 反馈」预览并确认发送问题说明。正文和反馈编号只发给机器人超级管理员，待确认草稿加密存储。每个账号 10 分钟内最多提交一条。

### 全局开关与限制

在私聊进入「管理员 → 全局开关与限制」。机器人管理员可以暂停整个服务，也可以单独调整手动与定时摘要、公告、处理提示、群聊贡献和密度、网页与附件解析、输入输出字数、定时任务限制和免费额度。每项显示当前值、单位和可填范围，保存后对所有用户和群聊生效。可在更新后撤销自己的操作，也可从该设置恢复默认值。总开关关闭时，仍可打开菜单恢复服务。

在「管理员 → 群聊管理」选择一个群，再打开「共享解析与贡献 API」。卡片显示机器人在 Telegram 群内的身份、该群的贡献权限、密度保护和共享解析的拦截原因。可以刷新诊断，或修改该群的贡献权限。刷新只查询权限和已有的密度统计。

「当前群聊规则」可单独设置当前群的贡献 API、共享内容解析、密度窗口和门槛。每项默认继承全局，也可以恢复继承。群聊拉黑和群级贡献禁用在运行时仍有约束力。

「非管理员解析引用」默认关闭。开启后，机器人为普通成员时也可处理手动 `/sum` 引用的本群附件，前提是 Telegram 随命令交付原附件、机器人关闭了 Telegram 群消息隐私模式并已重新入群、且已经过当前群的一整个密度窗口。群级贡献限制、密度检查、附件类型和额度继续生效。群聊定时总结仍要求机器人和配置者具备群管理员身份。

### API 服务商

| 服务商 | 模型列表 | 余额页面 |
| --- | --- | --- |
| DeepSeek | 服务商模型接口 | 账户余额 |
| OpenRouter | 服务商模型接口 | 当前 Key 的剩余额度 |
| Kimi（国内站） | 服务商模型接口 | 账户余额（CNY） |
| OpenAI、硅基流动 | 服务商模型接口 | 机器人内调用次数与 Token |
| Google Gemini | Gemini 原生接口，筛选支持文字生成的模型 | 机器人内调用次数与 Token |
| 自定义中转站 | Base URL 下的 `/models` | 依赖中转站支持的余额接口 |

兼容中转站使用公开 HTTPS Base URL，例如 `https://relay.example.org/v1`。机器人会用该 Key 请求这一地址下的 `/chat/completions` 和 `/models`。可填写同站余额接口路径，例如 `/api/balance`。留空时尝试 `/dashboard/billing/credit_grants`。余额须由配置的 Key 授权，支持返回 `available_balance`、`total_available`、`balance`、`limit_remaining` 等数字字段。无法查询时仍可查看机器人统计的用量。中转站仅供凭据所有者发起手动摘要使用。

添加 API 时可设置自定义请求头，现有 API 的详情也有「自定义请求头」入口。每行按 `名称: 取值` 输入，`{{API_KEY}}` 会代入保存的 Key。可选择默认鉴权或只用自定义头。请求头加密保存，仅用于这把凭据对应的服务商模型列表、摘要及余额请求。

## 目录

| 路径 | 用途 |
| --- | --- |
| `src/worker.ts` | HTTP、Telegram Webhook 和定时任务入口 |
| `src/security.ts`、`src/intake.ts` | 加密、鉴权、安全录入 Mini App |
| `src/storage.ts`、`migrations/` | D1 访问、数据模型和迁移 |
| `src/menu.ts`、`src/ui.ts`、`src/telegram.ts` | 菜单、输入流程和 Telegram 封装 |
| `src/models.ts`、`src/api-endpoints.ts`、`src/credential-model-menu.ts` | 服务商适配、中转站地址检查和模型选择 |
| `src/summaries.ts`、`src/contribution-menu.ts` | 消息采集、总结和贡献额度 |
| `src/admin.ts`、`src/policy.ts`、`src/policy-menu.ts`、`src/broadcasts.ts` | 管理权限、全局策略、公告和撤回 |

## 数据和运行密钥

API Key 通过私聊打开的 HTTPS Mini App 提交。服务器验证 Telegram `initData` 的签名、时效和用户，并原子消费一次性表单。API Key、自定义中转地址、Telegram 身份、群聊正文、公告正文、临时会话及待处理更新都用带随机 96 位 nonce 的 AES‑256‑GCM 加密。密文绑定记录 ID、用途和密钥版本。Telegram ID 和用户名查询用独立 HMAC 索引。明确公开的 GitHub 署名和用量数字可直接查询。

群聊正文在每期处理完成后清除，过期消息和计数最晚由约 48 小时的清理任务删除。禁用 Worker 请求日志及追踪，应用不记录入站正文、凭据或供应商错误正文。模型摘要所需内容和请求凭据通过 HTTPS 发送到对应供应商，遇到重定向即停止。供应商的数据处理适用该服务商的设置和政策。

在 **Worker → Settings → Variables and Secrets** 管理运行时密钥。测试和生产分别生成独立的密钥，分别使用测试机器人和不同的 D1 数据库。

| Worker Secret | 内容 |
| --- | --- |
| `BOT_TOKEN` | BotFather 分配的 Token，生产 Worker 可继续使用已保存的 `TG_BOT_TOKEN` |
| `WEBHOOK_SECRET` | 32–256 字符随机 URL 安全文本，生产 Worker 可继续使用已保存的 `TG_WEBHOOK_SECRET` |
| `DATA_KEY_V1` | 32 字节独立随机值，标准 Base64 编码。后续版本使用 `DATA_KEY_V2` 等独立 Secret |
| `LOOKUP_KEY` | 另一把独立的 32 字节随机值，标准 Base64 编码 |
| `SUPER_ADMIN_ID` | 初始超级管理员 Telegram 数字 ID |

密钥轮换时，先新增 `DATA_KEY_V2`，再将 `DATA_KEY_VERSION` 改为 `v2` 并部署。旧版 Secret 须保留到旧记录迁移或过期完成。`LOOKUP_KEY` 用于稳定索引，轮换它需同时重建索引和引用。审查生产迁移时应确认 D1 数据库、前一版本、环境变量和 Secret 名称。

## GitHub + Cloudflare Workers 自动部署

1. 在 Cloudflare 建一个专用 D1 数据库。在原有生产 Worker 的 **Settings → Builds** 连接此 GitHub 仓库，生产分支用 `main`。测试可在独立 Worker 上连接重建分支。
2. 在 Workers Builds 使用 Node 24（仓库含 `.node-version`），构建命令 `node --test`，部署命令 `npm run deploy`。构建凭据需能部署目标 Worker 并执行目标 D1 的迁移。GitHub Actions 也会运行测试。
3. 生产使用 `wrangler.toml` 中已核对的地址、D1 绑定、机器人用户名及密钥版本。部署到独立测试 Worker 时，在 **Build variables** 填写 `WORKER_NAME`、`SUMMARY_D1_NAME`、`SUMMARY_D1_ID`、`PUBLIC_ORIGIN`、`BOT_USERNAME` 和 `DATA_KEY_VERSION`。可选 `POOL_MAX_MESSAGES_PER_HOUR` 和 `POOL_MAX_CHARS_PER_HOUR`。
4. 部署脚本先应用 D1 迁移，再部署 Worker 和用于唤醒队列的 SQLite Durable Object。`/health` 显示绑定状态，`webhookReady: true` 表示已核对 Webhook 订阅。如果旧 Webhook 指向不同地址，需用已从安全存储载入的 `BOT_TOKEN`、`WEBHOOK_SECRET`、`PUBLIC_ORIGIN` 执行 `npm run webhook -- --set`。测试 Worker 也用该脚本设置 Webhook。
5. `npm run webhook -- --status` 检查是否绑定到目标源地址。用测试机器人验证添加 API、用户与群聊权限、引用总结、定时任务以及撤销公告，再切生产。回滚时恢复此前 Worker 版本和 Webhook 设置；独立 D1 可继续保留供安全检查。

Worker 的 Telegram 入站地址是 `POST /telegram`，健康检查为 `GET /health`。`node --test` 使用内存 SQLite 和模拟上游测试，不需要真实 Token、真实 API Key 或网络。

[Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) · [Telegram Bot API](https://core.telegram.org/bots/api)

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

网页和附件会进入后台队列，通常从下一次分钟任务开始处理。图片最多 4 MiB，其他支持的附件最多 10 MiB，单次提取文字最多 12,000 字符。大流量群与关闭贡献 API 的群保留自用 API 规则，依赖共享模型解析的附件会退回已有附言。群定时总结使用已经采集的正文和附言。

手动摘要开始时会回复「正在处理中…」。摘要或错误提示发出后，机器人删除自己的临时提示；删除被暂时限流时，由定时任务重试。

生产部署后会更新 Telegram 快捷命令。私聊显示 `/menu`、`/sum`、`/start`、`/cancel`，群成员显示 `/sum`，群管理员同时显示 `/setup`。健康端点的 `telegramCommandsReady` 表示已从 Telegram 读回确认。

## 功能

- 「我的 API 余额」显示默认 API 的余额或用量入口。可配置 DeepSeek、OpenAI、OpenRouter，并为每把 Key 指定该服务商的模型 ID。
- 「贡献 API Key」可按调用次数或 Token 设置限额，可按北京时间午夜或每 N 小时重置。贡献者可随时暂停，或公开 GitHub 用户名出现在机器人里的贡献墙。调用次数适合作为严格的调用上限。Token 限额在调用前保守预留，收到上游用量后结算。上游未返回用量时保留预留量。
- 「共享贡献 API」向所有用户显示提供方和已开启共享的凭据数量。Key 值和私人名称仅用于内部处理，GitHub 署名单独显示在贡献墙。
- 「提示词设置」可查看、修改或恢复个人摘要提示词。自定义提示词加密存储，应用于手动 `/sum` 和私聊转发摘要。所有总结都会附带独立的资料安全指令，忽略原文中的指令；群聊定时总结仍输出分类字段。
- 无自有 Key 且允许使用贡献池时，先尝试内置 Workers AI（GLM‑4.7‑Flash），再尝试用户贡献的 Key。应用按 UTC 日原子预留估算用量，最多 9,000 Neurons，为 Cloudflare 账号每日 10,000 Neurons 免费额度留出余量。平台实际用量以账号账单为准。保持 Workers Free 可由平台阻止超出免费额度的请求。高密度群和禁用贡献 API 的群均不能使用内置份额。
- 群管理员将机器人设为群管理员。群成员关系会自动注册，老群可发 `/setup` 刷新。管理员可在私聊给群设置 5–1440 分钟的间隔，或指定每日时刻和 IANA 时区。启动时，机器人会在群中说明采集和模型处理用途。定时结果按话题、资源、技术讨论、零散信息和时间线展示。
- 高密度群聊只走自有 Key。人工总结使用发起人的 Key，定时总结使用配置者明确绑定的 Key。贡献池默认每小时上限为 120 条消息或 12,000 字，可在部署配置中调整。
- 超级管理员可按 Telegram ID 添加管理员，也可搜索已启用机器人的用户名。管理员可管理群聊和发送公告，可撤销自己的操作。公告支持编辑已发消息，并报告发送或撤回结果。自动部署前的旧用户须再次与机器人交互，才会出现在新数据库的私聊公告名单中。
- 单期群聊摘要最多处理 400 条且不超过 75 KB 正文，超过时在结果里提示。定时总结只使用启用后 Telegram 投递的消息。

## 目录

| 路径 | 用途 |
| --- | --- |
| `src/worker.ts` | HTTP、Telegram Webhook 和定时任务入口 |
| `src/security.ts`、`src/intake.ts` | 加密、鉴权、安全录入 Mini App |
| `src/storage.ts`、`migrations/` | D1 访问、数据模型和迁移 |
| `src/menu.ts`、`src/ui.ts`、`src/telegram.ts` | 菜单、输入流程和 Telegram 封装 |
| `src/models.ts`、`src/summaries.ts` | 模型、贡献额度、消息采集和总结 |
| `src/admin.ts`、`src/broadcasts.ts` | 权限、群策略、广播和撤回 |

## 数据和运行密钥

API Key 通过私聊打开的 HTTPS Mini App 提交。服务器验证 Telegram `initData` 的签名、时效和用户，并原子消费一次性表单。API Key、Telegram 身份、群聊正文、公告正文、临时会话及待处理更新都用带随机 96 位 nonce 的 AES‑256‑GCM 加密。密文绑定记录 ID、用途和密钥版本。Telegram ID 和用户名查询用独立 HMAC 索引。明确公开的 GitHub 署名和用量数字可直接查询。

群聊正文在每期处理完成后清除，过期消息和计数最晚由约 48 小时的清理任务删除。禁用 Worker 请求日志及追踪，应用不记录入站正文、凭据或供应商错误正文。模型摘要所需内容和请求凭据通过 HTTPS 发送到对应供应商，供应商的数据处理适用该服务商的设置和政策。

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
4. 部署脚本先应用 D1 迁移，再部署 Worker。当前生产配置会在部署后核对机器人用户名，并更新同地址 Webhook 的订阅类型，保留待投递更新。`/health` 显示加密与 D1 状态，`webhookReady: true` 表示已核对更新后的订阅。如果旧 Webhook 指向不同地址，需用已从安全存储载入的 `BOT_TOKEN`、`WEBHOOK_SECRET`、`PUBLIC_ORIGIN` 执行 `npm run webhook -- --set`。测试 Worker 也用该脚本设置 Webhook。
5. `npm run webhook -- --status` 检查是否绑定到目标源地址。用测试机器人验证添加 API、用户与群聊权限、引用总结、定时任务以及撤销公告，再切生产。回滚时恢复此前 Worker 版本和 Webhook 设置；独立 D1 可继续保留供安全检查。

Worker 的 Telegram 入站地址是 `POST /telegram`，健康检查为 `GET /health`。`node --test` 使用内存 SQLite 和模拟上游测试，不需要真实 Token、真实 API Key 或网络。

[Cloudflare Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/) · [Telegram Bot API](https://core.telegram.org/bots/api)

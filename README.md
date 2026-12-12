# Telegram 消息总结机器人

在群里回复目标消息并发送 `/summary@你的机器人用户名`。私聊可直接转发目标消息，也可以回复目标消息后发送 `/summary`。机器人会在原会话里用简体中文回复摘要。使用 Telegram 的选中文字引用时，只总结选中的片段。

## 能读哪些消息

| 消息 | 摘要来源 |
| --- | --- |
| 整条文字、选中的引文、转发 | Telegram 提供的正文或引用片段 |
| 网页文章 | 转发或回复消息里的公开 HTTPS 链接，包括藏在「Source」或「原文」文字里的链接 |
| 图片、截图、静态贴纸 | Cloudflare 提取出的可见内容和消息附言。识图可能漏掉小字 |
| 语音、音频 | Whisper 转写和消息附言 |
| PDF、DOCX、XLSX、XLS、ODT、ODS | 可提取的文档内容，扫描件识别效果取决于转换服务 |
| TXT、MD、LOG、JSON、CSV、TSV | UTF-8 文本 |
| 投票、清单 | 问题、选项、可用票数、任务状态 |
| 视频、圆形视频、动图、动态贴纸 | Telegram 提供的封面或缩略图和附言 |

每次处理一条消息。引用相册中的单张图只处理该图，转发多条会分别回复。跨聊天只收到引用信息时，可选中原文引用或把原消息转发给机器人。网页需要公开访问，登录墙或仅靠页面脚本加载正文的站点可能无法读取。只收到标题或链接且读不到正文时，机器人会直接提示。每个 Telegram 附件最多 4 MiB，提取内容最多取前 12,000 个字符，并在部分内容读不到时给出提示。

## GitHub + Cloudflare 免费部署

需要 Telegram、GitHub 和 Cloudflare 账号，以及一台能运行 Node.js 22+ 的电脑来登记 Webhook。项目使用 Workers、Workflows 与 Workers AI 的免费额度。按免费套餐运行时，额度耗尽会暂停相应功能，无需 VPS、域名、OpenAI Key 或 Cloudflare API Token。Workers AI 有每日 10,000 Neurons 免费额度，图片、转写和文字摘要共享额度。

1. 在 [@BotFather](https://t.me/BotFather) 用 `/newbot` 创建一个新机器人。保存 Bot Token 并记下机器人用户名。群里使用带用户名的命令，可以保留 Telegram 默认群隐私设置。
2. 解压，将本目录中的文件推送到 GitHub 仓库。Cloudflare 控制台打开 **Workers & Pages → Create application → Import a repository**，选择该仓库。Worker 名称使用 `wrangler.toml` 里的 `telegram-summary-bot`，部署命令用 `npx wrangler deploy`。选仓库的主分支，后续推送会自动部署。
3. 在 Worker 的 **Settings → Variables and Secrets** 中设置以下变量并部署。Webhook 密钥可用 `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` 生成。

   | 名称 | 类型 | 值 |
   | --- | --- | --- |
   | `TG_BOT_TOKEN` | Secret | BotFather 提供的 Bot Token |
   | `TG_WEBHOOK_SECRET` | Secret | 随机生成的 Webhook 密钥 |
   | `BOT_USERNAME` | Text | 机器人用户名，例如 `example_summary_bot` |
   | `DEEPSEEK_API_KEY` | Secret（可选） | 启用 DeepSeek Flash 生成摘要，按 DeepSeek API 用量计费 |
   | `ALLOWED_USER_IDS` | Text（可选） | 逗号分隔的 Telegram 用户数字 ID |
   | `ALLOWED_CHAT_IDS` | Text（可选） | 逗号分隔的聊天数字 ID |

   两个可选名单都设置时需同时匹配。留空则开放给所有可触发该机器人的 Telegram 用户。`/id` 可查询用户和聊天 ID，群里使用 `/id@机器人用户名`。
4. 在电脑上把 `.dev.vars.example` 复制为 `.dev.vars`。填入同样的 Token、Webhook 密钥和实际的 `workers.dev` 地址。在项目目录运行 `npm run webhook` 完成登记。脚本运行本身无需安装 npm 依赖，且 `.dev.vars` 已被 Git 忽略。
5. 向机器人私聊发 `/start`，再转发一条文字或语音测试。可运行 `npm run webhook -- --status` 查看 Telegram 的 Webhook 状态。

也可用命令行部署。执行 `npm ci` 和 `npm run deploy`，按 Wrangler 提示登录 Cloudflare，随后按第 3 步和第 4 步配置。启动机器人以后电脑可以关机。

默认由 Cloudflare Workers AI 处理提交的内容。配置 DeepSeek 密钥后，附件仍由 Workers AI 解析，提取出的文字和引文会发到 DeepSeek 生成摘要。Cloudflare Workflows 保留处理状态 1 天，方便后台恢复并减少 Telegram 重复投递产生的重复摘要。

## 即时预览

此功能使用现有 Worker 的一项可选密钥。配置后，只有指定主账号在机器人私聊中提交公开链接、且原网页读取失败时，才会用闲置账号尝试获取 Telegram 即时预览正文。部分缓存和只有标题的预览按读取失败处理。

也可以打开 Worker 的 `/instant-view/setup`，在浏览器中授权并测试文章。页面只在尚未配置 `TG_INSTANT_VIEW` 时开放。它通过浏览器直接连接 Telegram，正文测试成功后可将会话复制到 Cloudflare 的 Secret 设置。扫码或验证码登录均可。

1. 用主账号向机器人发送 `/id`，记下自己的 Telegram ID。
2. 在项目目录运行 `npm ci` 和 `npx wrangler login`，登录已部署这台机器人的 Cloudflare 账号。
3. 运行 `npm run instant-view:authorize -- <文章链接>`，按提示在本地输入主账号 ID 和闲置账号的 API ID、API Hash 与登录验证码。这一步会先测试文章正文。成功后，脚本直接把会话写入现有 Worker 的 `TG_INSTANT_VIEW` Secret。
4. 用主账号在机器人私聊中重试原链接。读到预览正文时，机器人会在摘要后注明来源。

登录会话可代表闲置账号操作，请只放在 Cloudflare Secret。停用时可删除 `TG_INSTANT_VIEW`，然后在闲置账号「设置 → 设备」结束这次登录会话。

## 本地验证

```sh
npm test
npm ci
npx wrangler deploy --dry-run
```

[Telegram Bot API](https://core.telegram.org/bots/api) · [Cloudflare GitHub 集成](https://developers.cloudflare.com/workers/ci-cd/builds/git-integration/github-integration/) · [Workers AI 免费额度](https://developers.cloudflare.com/workers-ai/platform/pricing/)

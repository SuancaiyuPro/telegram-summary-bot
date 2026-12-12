import { secretBindings } from './security.ts';
import { all } from './storage.ts';

function toggle(label: string, detail: string) {
  return { label, detail, initial: 1, min: 0, max: 1, unit: '' };
}

function limit(label: string, detail: string, unit: string, initial: number, min: number, max: number) {
  return { label, detail, initial, min, max, unit };
}

export const policyDefinitions = {
  enabled: toggle('机器人总开关', '暂停所有用户和群聊的摘要、采集与公告。管理员菜单仍可打开并恢复服务。'),
  privateSummary: toggle('私聊手动摘要', '允许用户在私聊发原文、转发或用 /sum 总结。'),
  groupSummary: toggle('群聊手动摘要', '允许群成员回复消息使用 /sum。'),
  schedules: toggle('群聊定时摘要', '允许机器人采集已启用群的正文并按原计划发送摘要。关闭期间暂停采集和发送。'),
  announcements: toggle('公告发送', '暂停新公告和排队发送的公告，已发公告仍可以撤销。'),
  notice: toggle('正在处理提示', '手动摘要开始时发临时提示，发送结果后删除。'),
  privatePool: toggle('私聊使用贡献 API', '私聊没有自有 API 时，允许自动使用贡献池中的来源。'),
  groupPool: toggle('群聊使用贡献 API', '群聊没有自有 API 时，可按密度和该群权限使用贡献池。'),
  groupMedia: toggle('群聊共享内容解析', '群聊可以用共享服务识图、转写和解析文档，同时检查该群权限与密度。关闭后仍可读公开链接、纯文本文件及附言。'),
  densityProtection: toggle('高密度保护', '触及一项密度门槛的群聊只用自有 API。关闭只移除密度这项检查。'),
  densityWindow: limit('密度统计时段', '按最近这段时间检查群聊活跃度；定时任务也会检查整期平均密度。', '分钟', 60, 5, 120),
  densityMessages: limit('消息数门槛', '在一个密度统计时段内达到这个条数，就算高密度。', '条', 120, 1, 3000),
  densityChars: limit('文字量门槛', '在一个密度统计时段内达到这个字数，就算高密度。', '字', 12000, 20, 150000),
  memberQuoteMedia: { ...toggle('非管理员解析引用', '仅限机器人作为普通成员时，通过 /sum 解析 Telegram 提供的本群被引用附件。需关闭机器人的群消息隐私模式并重新邀请进群。'), initial: 0 },
  minText: limit('手动摘要最低字数', '少于这个字数的正文、引文和文件文本不生成摘要。', '字', 20, 0, 1000),
  maxInput: limit('手动摘要资料上限', '较长的网页、文件或正文按前若干字符总结。', '字', 12000, 1000, 24000),
  maxOutput: limit('手动摘要正文上限', '机器人会按此长度截断手动摘要。默认提示词中的长度说明也会对应调整。', '字', 500, 50, 1500),
  foldAfter: limit('自动折叠字数', '手动摘要和公告超过这个字数会折叠；填 0 可关闭自动折叠。', '字', 25, 0, 1500),
  promptChars: limit('自定义提示词上限', '限制新保存的个人提示词字符数。', '字', 1800, 100, 1800),
  announcementChars: limit('公告正文上限', '限制新写或重新编辑的公告正文长度。', '字符', 3800, 100, 3800),
  web: toggle('读取公开网页', '读取所提供链接的正文。关闭时可以用已有文字摘要。'),
  textFiles: toggle('读取纯文本文件', '控制 TXT、MD、LOG、JSON、CSV、TSV 等文本文件。'),
  images: toggle('识别图片和缩略图', '控制图片、截图、贴纸和视频封面识别。'),
  audio: toggle('语音和音频转写', '控制 Whisper 转写。'),
  documents: toggle('解析文档和表格', '控制 PDF、DOCX、XLSX、XLS、ODT、ODS。'),
  webKb: limit('网页下载上限', '页面超过此大小时只保留消息已有正文。', 'KiB', 768, 64, 768),
  imageMb: limit('单张图片上限', '也适用于贴纸、视频封面和缩略图。', 'MiB', 4, 1, 4),
  audioMb: limit('单份音频大小上限', '语音和音频同时受文件大小与时长限制。', 'MiB', 10, 1, 10),
  audioMinutes: limit('单份音频时长上限', '超过这个时长不转写。', '分钟', 10, 1, 10),
  documentMb: limit('单份文档大小上限', '适用于文档和表格。', 'MiB', 10, 1, 10),
  textMb: limit('单份文本文件大小上限', '适用于直接读取的纯文本文件。', 'MiB', 10, 1, 10),
  scheduleMin: limit('定时总结最短间隔', '已设置的间隔任务也会应用这个下限。每日固定时间的任务按所选时区运行。', '分钟', 5, 5, 1440),
  scheduleMax: limit('定时总结最长间隔', '已设置的间隔任务也会应用这个上限。', '分钟', 1440, 5, 1440),
  scheduleMessages: limit('每期读取消息上限', '每次定时总结最多读取这么多条群消息。', '条', 400, 1, 400),
  scheduleKb: limit('每期输入大小上限', '定时总结正文的 UTF-8 总大小上限。', 'KB', 75, 1, 75),
  sectionChars: limit('每个群聊分类字数', '限制定时摘要中每个分类的显示长度。', '字', 300, 25, 350),
  aiPool: toggle('Workers AI 免费池', '控制内置免费模型和共享模型解析调用。'),
  aiDaily: limit('Workers AI 每日额度', '全机器人免费池估算用量，以 UTC 00:00 重置。填 0 停止新调用。', 'Neurons', 9000, 0, 9000),
  keysPerUser: limit('每个账号可添加 API 数', '达到上限后无法继续新增，已有凭据可以继续使用或移除。', '把', 20, 1, 20),
  shareRequests: limit('单把贡献 Key 次数上限', '按贡献者设置的周期执行，同时取贡献者上限与此上限中较小的值。', '次', 999999999, 1, 999999999),
  shareTokens: limit('单把贡献 Key Token 上限', 'Token 是模型计量单位。按贡献者设置的周期执行，同时取较小的上限。', 'Token', 999999999, 1, 999999999)
};

export type PolicyKey = keyof typeof policyDefinitions;
export type BotPolicy = Record<PolicyKey, number>;
export const groupPolicyKeys = ['groupPool', 'groupMedia', 'densityProtection', 'densityWindow', 'densityMessages', 'densityChars', 'memberQuoteMedia'] as const;
export type GroupPolicyKey = typeof groupPolicyKeys[number];

const defaults = Object.fromEntries(Object.entries(policyDefinitions).map(([key, item]) => [key, item.initial])) as BotPolicy;
const scoped = new WeakMap<object, BotPolicy>();

export function isPolicyKey(key: string): key is PolicyKey {
  return Object.hasOwn(policyDefinitions, key);
}

export function validValue(key: PolicyKey, value: number) {
  const { min, max } = policyDefinitions[key];
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

export function defaultPolicy(env): BotPolicy {
  const current = { ...defaults };
  const messages = Number(env.POOL_MAX_MESSAGES_PER_HOUR);
  const chars = Number(env.POOL_MAX_CHARS_PER_HOUR);
  if (validValue('densityMessages', messages)) current.densityMessages = messages;
  if (validValue('densityChars', chars)) current.densityChars = chars;
  return current;
}

export async function readPolicy(env) {
  const state = defaultPolicy(env);
  for (const row of await all(env, 'SELECT key,value FROM bot_policy')) {
    if (isPolicyKey(row.key) && validValue(row.key, row.value)) state[row.key] = row.value;
  }
  return state;
}

export async function withPolicy(env) {
  const request = Object.create(env);
  request[secretBindings] = env[secretBindings] ?? env;
  scoped.set(request, await readPolicy(env));
  return request;
}

export const botPolicy = (env): BotPolicy => scoped.get(env) ?? defaultPolicy(env);

export function isGroupPolicyKey(key: string): key is GroupPolicyKey {
  return (groupPolicyKeys as readonly string[]).includes(key);
}

export async function groupPolicy(env, chat: string) {
  const inherited = botPolicy(env);
  const overrides: Partial<Record<GroupPolicyKey, number>> = {};
  const rows = await all(env, 'SELECT key,value FROM group_policy WHERE group_id=? AND value IS NOT NULL', chat);
  for (const { key, value } of rows) {
    if (isGroupPolicyKey(key) && validValue(key, value)) overrides[key] = value;
  }
  return { inherited, overrides, effective: { ...inherited, ...overrides } };
}

export function scheduleInterval(value: number, policy: BotPolicy) {
  return Math.max(policy.scheduleMin, Math.min(policy.scheduleMax, value));
}

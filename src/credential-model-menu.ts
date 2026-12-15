import { modelIdPattern } from './api-endpoints.ts';
import { listCredentialModels, modelMessage, personalMediaCredential, providers, quotaLabel, setCredentialModel, storedCredential } from './models.ts';
import { botPolicy } from './policy.ts';
import { id } from './security.ts';
import { one, setSession, takeSession } from './storage.ts';
import { redact } from './summaries.ts';
import { button, clip } from './telegram.ts';
import { pageNumber, prompt, screen } from './ui.ts';
import { formButton } from './intake.ts';

export const keyFor = ({ env, actor }, key: string) => one(env, 'SELECT * FROM credentials WHERE id=? AND owner=?', key, actor);
export const keyLabel = info => clip(redact(info.label), 28);

export async function credentialDetails(context, row, notice = '') {
  const { env } = context;
  const info = await storedCredential(env, row);
  const [balance, use] = await Promise.all([quotaLabel(env, row), one(env, 'SELECT * FROM usage_totals WHERE credential=?', row.id)]);
  const rows = [[button('模型列表', `models:${row.id}`), button('输入模型 ID', `modelinput:${row.id}`)]];
  rows.push([button('自定义请求头', `keyheaders:${row.id}`), button('自有附件解析', `keymedia:${row.id}`)]);
  if (!row.preferred) rows.push([button('设为默认 API', `default:${row.id}`)]);
  if (row.provider !== 'custom') rows.push([button('设置贡献', `share:${row.id}`)]);
  rows.push([button('移除 API Key', `del:${row.id}`)]);
  const provider = providers[row.provider].label;
  const relay = row.provider === 'custom' && URL.parse(info.baseUrl)?.hostname;
  const name = info.label ? ` · ${keyLabel(info)}` : '';
  return screen(context, `${notice ? `${notice}\n\n` : ''}${provider}${name}\n${relay ? `站点 ${relay}\n` : ''}模型 ${info.model ? redact(info.model) : '待选择'}\n${balance}\n机器人内用量 ${use?.requests ?? 0} 次 / ${use?.tokens ?? 0} Token`, rows, 'keys');
}

async function listModels(context, row, requestedPage: number) {
  const { env, actor } = context;
  const manual = [button('输入模型 ID', `modelinput:${row.id}`)];
  const back = `key:${row.id}`;
  let models;
  try {
    models = await listCredentialModels(env, row);
  } catch (error) {
    return screen(context, `无法读取模型列表。\n${modelMessage(error)}\n也可以输入服务商提供的模型 ID。`, [manual], back);
  }
  if (!models.length) return screen(context, '上游未返回可选模型。可以输入服务商提供的模型 ID。', [manual], back);
  const size = 8;
  const page = Math.min(requestedPage, Math.floor((models.length - 1) / size));
  const options = models.slice(page * size, page * size + size);
  const ticket = id().slice(0, 12);
  await setSession(env, actor, 'credential-models', { key: row.id, models: options, ticket, version: row.version });
  const rows = options.map((model, index) => [button(clip(redact(model), 58), `modelpick:${ticket}.${index}`)]);
  const pages = [];
  if (page > 0) pages.push(button('上一页', `models:${row.id}.${page - 1}`));
  if ((page + 1) * size < models.length) pages.push(button('下一页', `models:${row.id}.${page + 1}`));
  if (pages.length) rows.push(pages);
  rows.push(manual);
  return screen(context, '模型列表 · 选择这把 API Key 使用的模型', rows, back);
}

function modelPrompt(context, row, retry = false) {
  const text = retry ? '请输入有效的模型 ID，最多 120 个字符。' : '发送服务商给出的模型 ID，例如 gpt-5-mini。请只发模型 ID。';
  return prompt(context, 'credential-model-input', { key: row.id, version: row.version }, text, `key:${row.id}`);
}

async function mediaPage(context, row, notice = '') {
  const info = await storedCredential(context.env, row);
  const policy = botPolicy(context.env);
  const [image, audio] = await Promise.all([
    personalMediaCredential(context.env, context.actor, 'image'),
    personalMediaCredential(context.env, context.actor, 'audio')
  ]);
  const rows = [
    [button('设置图片模型', `keyvision:${row.id}`), button('设置语音转写模型', `keyaudio:${row.id}`)]
  ];
  if (info.visionModel) rows.push([button('停用图片识别', `keyvisionoff:${row.id}`)]);
  if (info.transcriptionModel) rows.push([button('停用语音转写', `keyaudiooff:${row.id}`)]);
  const status = (model, selected, enabled) => {
    if (!model) return '未配置';
    const state = !enabled ? '管理员已暂停' : selected?.row.id !== row.id ? '由另一把自有 API 处理'
      : !info.model ? '待设置摘要模型' : '生效中';
    return `${redact(model)}（${state}）`;
  };
  return screen(context, [
    notice, '自有附件解析',
    `图片模型 · ${status(info.visionModel, image, policy.images)}`,
    `语音模型 · ${status(info.transcriptionModel, audio, policy.audio)}`,
    '优先使用已配置对应附件模型的默认 API，其次使用最早添加且已配置该类型模型的自有 API。附件解析和摘要均消耗同一把 API 的额度。'
  ].filter(Boolean).join('\n'), rows, `key:${row.id}`);
}

function mediaPrompt(context, row, field, retry = false) {
  const hint = field === 'visionModel' ? '输入支持图片输入的模型 ID。' : row.provider === 'gemini'
    ? '输入 Gemini 中支持音频输入并输出文字的模型 ID。'
    : '输入服务商提供的语音转写模型 ID。服务商需支持 audio/transcriptions，并支持你发送的音频格式。';
  return prompt(context, 'credential-media-input', { key: row.id, version: row.version, field },
    retry ? `模型 ID 无效，请重新输入。\n${hint}` : hint, `keymedia:${row.id}`);
}

export async function credentialModelMenu(context, action: string, value: string) {
  const [key, choice] = value.split('.');
  if (action === 'modelpick') {
    const session = await takeSession(context.env, context.actor);
    const data = session?.data;
    if (session?.view !== 'credential-models' || data?.ticket !== key || !/^[0-7]$/.test(choice ?? '')) return modelExpired(context);
    return credentialModelInput(context, session, data.models[Number(choice)]);
  }
  const row = await keyFor(context, key);
  if (!row) return modelExpired(context);
  if (action === 'keyheaders') return screen(context, '自定义请求头\n打开安全表单，可以替换这把 API 的请求头。', [[await formButton(context.env, context.actor, key)]], `key:${key}`);
  if (action === 'keymedia') return mediaPage(context, row);
  if (action === 'keyvision' || action === 'keyaudio') return mediaPrompt(context, row, action === 'keyvision' ? 'visionModel' : 'transcriptionModel');
  if (action === 'keyvisionoff' || action === 'keyaudiooff') {
    const field = action === 'keyvisionoff' ? 'visionModel' : 'transcriptionModel';
    if (!await setCredentialModel(context.env, row, null, field)) return modelExpired(context);
    return mediaPage(context, await keyFor(context, row.id) ?? row, '已停用。');
  }
  return action === 'models' ? listModels(context, row, pageNumber(choice)) : modelPrompt(context, row);
}

function modelExpired(context) {
  return screen(context, '模型选择已失效，请重新打开这把 API Key。', [], 'keys');
}

export async function credentialModelInput(context, session, text: string) {
  const row = await keyFor(context, session.data.key);
  if (!row || row.version !== session.data.version) return modelExpired(context);
  const model = text?.trim();
  if (session.view === 'credential-media-input') {
    const field = session.data.field;
    if (!['visionModel', 'transcriptionModel'].includes(field)) return modelExpired(context);
    if (!model || !await setCredentialModel(context.env, row, model, field)) return mediaPrompt(context, row, field, true);
    return mediaPage(context, await keyFor(context, row.id) ?? row, '已保存附件模型。');
  }
  if (!model || !modelIdPattern.test(model) || !await setCredentialModel(context.env, row, model)) {
    return session.view === 'credential-model-input' ? modelPrompt(context, row, true) : modelExpired(context);
  }
  return credentialDetails(context, await keyFor(context, row.id) ?? row, '模型已更新。');
}

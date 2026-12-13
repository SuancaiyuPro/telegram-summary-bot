import { id } from './security.ts';
import { providers } from './models.ts';
import { all, one, run, setSession, takeSession } from './storage.ts';
import { groupAccess } from './summaries.ts';
import { button } from './telegram.ts';
import { pageNumber, screen } from './ui.ts';
import { workersAiEnabled } from './workers-ai.ts';

const size = 7;
const publicSource = (row, group = false) => `${providers[row.provider]?.label ?? '共享 API'} · ${row.github ? '@' + row.github + ' ' : ''}#${row.id.slice(0, 6)}${group && row.scheduled_sharing ? ' · 允许定时' : ''}`;

export async function poolSelection(context, value: string) {
  const { env, actor, to } = context;
  const [scope, position] = value.split('.');
  const chat = scope === 'private' ? null : scope;
  if (chat && !await groupAccess(env, chat, to)) return screen(context, '群设置权限已变化。', [], 'groups');
  const page = pageNumber(position);
  const back = chat ? `ga:${chat}` : 'shared';
  const current = (await one(env, `SELECT contribution_id FROM ${chat ? 'chats' : 'people'} WHERE id=?`, chat ?? actor))?.contribution_id;
  const source = current && current !== 'workers-ai' ? await one(env,
    "SELECT id,provider,github,scheduled_sharing FROM credentials WHERE id=? AND sharing=1 AND provider<>'custom'", current) : null;
  const choice = !current ? '自动选择' : current === 'workers-ai' ? 'Workers AI' : source ? publicSource(source, Boolean(chat)) : '指定来源已停用';
  const list = await all(env, "SELECT id,provider,github,scheduled_sharing FROM credentials WHERE sharing=1 AND provider<>'custom' AND owner<>? ORDER BY provider,id LIMIT ? OFFSET ?",
    actor, size + 1, page * size);
  const options = [{ id: 'auto', title: '自动选择' }];
  if (workersAiEnabled(env)) options.push({ id: 'workers-ai', title: 'Workers AI · 内置' });
  for (const item of list.slice(0, size)) options.push({ id: item.id, title: publicSource(item, Boolean(chat)) });
  const ticket = id().slice(0, 12);
  await setSession(env, actor, 'choose-pool-source', { chat, ticket, options: options.map(item => item.id) });
  const rows = options.map((item, index) => [button(item.title, `poolpick:${ticket}.${index}`)]);
  const pages = [];
  if (page) pages.push(button('上一页', `poolselect:${scope}.${page - 1}`));
  if (list.length > size) pages.push(button('下一页', `poolselect:${scope}.${page + 1}`));
  if (pages.length) rows.push(pages);
  return screen(context, `贡献 API\n当前 · ${choice}\n指定来源仍受共享状态、额度和群聊规则限制。`, rows, back);
}

export async function selectPoolSource(context, value: string) {
  const { env, actor, to } = context;
  const [ticket, index] = value.split('.');
  const session = await takeSession(env, actor);
  const data = session?.data;
  if (session?.view !== 'choose-pool-source' || data?.ticket !== ticket || !/^\d$/.test(index ?? '')) return screen(context, '选择已失效，请重新打开。', [], 'home');
  const chat = data.chat;
  if (chat && !await groupAccess(env, chat, to)) return screen(context, '群设置权限已变化。', [], 'groups');
  const source = data.options[Number(index)];
  if (!source) return screen(context, '未找到这个共享来源。', [], chat ? `ga:${chat}` : 'shared');
  if (source === 'workers-ai' ? !workersAiEnabled(env) : source !== 'auto' && !await one(env,
    "SELECT 1 FROM credentials WHERE id=? AND sharing=1 AND provider<>'custom' AND owner<>?", source, actor)) {
    return screen(context, '该来源已停用。', [[button('重新选择', `poolselect:${chat ?? 'private'}`)]], chat ? `ga:${chat}` : 'shared');
  }
  await run(env, `UPDATE ${chat ? 'chats' : 'people'} SET contribution_id=? WHERE id=?`, source === 'auto' ? null : source, chat ?? actor);
  return screen(context, '已更新贡献 API 选择。', [[button('查看当前选择', `poolselect:${chat ?? 'private'}`)]], chat ? `ga:${chat}` : 'shared');
}

import { groupPolicy, groupPolicyKeys, isGroupPolicyKey, policyDefinitions, validValue, type GroupPolicyKey } from './policy.ts';
import { displayValue } from './policy-menu.ts';
import { openSeal } from './security.ts';
import { one, saveAdminChange, stmt } from './storage.ts';
import { button } from './telegram.ts';
import { editButtons, prompt, screen } from './ui.ts';

const routeNames = new Set(['gr', 'gri', 'grn', 'grs', 'grr']);
export const isGroupPolicyRoute = (action: string) => routeNames.has(action);
export const groupRuleItem = (chat: string, key: GroupPolicyKey) => `gri:${chat}.${groupPolicyKeys.indexOf(key)}`;

function fieldValue(key: GroupPolicyKey, value: number, overridden: boolean) {
  return `${displayValue(key, value)} · ${overridden ? '本群设置' : '继承全局'}`;
}

async function editNumber(context, chat: string, key: GroupPolicyKey, notice = '') {
  const field = policyDefinitions[key];
  return prompt(context, 'group-rule-number', { chat, key },
    `${notice ? `${notice}\n` : ''}发送本群「${field.label}」的数值。\n范围 ${field.min.toLocaleString('zh-CN')}–${field.max.toLocaleString('zh-CN')} ${field.unit}。`, groupRuleItem(chat, key));
}

async function saveRule(context, chat: string, key: GroupPolicyKey, value: number | null) {
  const { env, actor } = context;
  const index = groupPolicyKeys.indexOf(key);
  const back = groupRuleItem(chat, key);
  const before = await one(env, 'SELECT value,version FROM group_policy WHERE group_id=? AND key=?', chat, key);
  if ((before?.value ?? null) === value) return groupPolicyMenu(context, 'gri', `${chat}.${index}`);
  const command = before
    ? stmt(env, 'UPDATE group_policy SET value=?,version=version+1 WHERE group_id=? AND key=? AND version=?', value, chat, key, before.version)
    : stmt(env, 'INSERT OR IGNORE INTO group_policy(group_id,key,value) SELECT id,?,? FROM chats WHERE id=?', key, value, chat);
  const audit = await saveAdminChange(env, actor, 'group-policy', chat, { key, value: before?.value ?? null, version: (before?.version ?? 0) + 1 }, command);
  if (!audit) return screen(context, '规则有变化，请刷新后重试。', [], back);
  const status = value === null ? '已恢复继承全局设置。' : `已对本群生效 · ${displayValue(key, value)}`;
  return screen(context, `${policyDefinitions[key].label}\n${status}`, [editButtons(`au:${audit}`, back)], `gr:${chat}`);
}

export function undoGroupRule(env, chat: string, old) {
  if (!isGroupPolicyKey(old?.key) || (old.value !== null && !validValue(old.key, old.value))) return null;
  return {
    command: stmt(env, 'UPDATE group_policy SET value=?,version=version+1 WHERE group_id=? AND key=? AND version=?', old.value, chat, old.key, old.version),
    back: groupRuleItem(chat, old.key)
  };
}

export async function groupPolicyMenu(context, action: string, value: string) {
  const { env } = context;
  const [chat, index, choice] = value.split('.');
  if (!/^[a-f0-9]{48}$/.test(chat)) return screen(context, '未找到此群聊。', [], 'ag');
  const row = await one(env, 'SELECT identity FROM chats WHERE id=?', chat);
  if (!row) return screen(context, '未找到此群聊。', [], 'ag');
  const key = /^\d$/.test(index ?? '') ? groupPolicyKeys[Number(index)] : undefined;
  const field = key && policyDefinitions[key];

  if (action === 'grn' && field?.unit) return editNumber(context, chat, key);
  if (action === 'grs' && field && !field.unit && /^[01]$/.test(choice ?? '')) return saveRule(context, chat, key, Number(choice));
  if (action === 'grr' && field) return saveRule(context, chat, key, null);

  const { inherited, effective, overrides } = await groupPolicy(env, chat);
  if (action !== 'gri' || !field) {
    const group = await openSeal(env, 'chat', chat, row.identity);
    const rows = groupPolicyKeys.map(item => [
      button(`${policyDefinitions[item].label} · ${fieldValue(item, effective[item], Object.hasOwn(overrides, item))}`, groupRuleItem(chat, item))
    ]);
    return screen(context, `${group.title} · 当前群聊规则\n设为本群规则的项目优先使用本群值。其余项目跟随全局设置。`, rows, `agh:${chat}`);
  }

  const edited = Object.hasOwn(overrides, key);
  const rows = field.unit ? [[button('设置本群数值', `grn:${chat}.${index}`)]] : [[
    button('本群开启', `grs:${chat}.${index}.1`), button('本群关闭', `grs:${chat}.${index}.0`)
  ]];
  if (edited) rows.push([button('恢复继承全局', `grr:${chat}.${index}`)]);
  return screen(context, `${field.label}\n当前　${fieldValue(key, effective[key], edited)}\n全局　${displayValue(key, inherited[key])}\n${field.detail}`, rows, `gr:${chat}`);
}

export async function groupPolicyInput(context, session, text: string) {
  const { chat, key } = session.data ?? {};
  if (!/^[a-f0-9]{48}$/.test(chat ?? '') || !isGroupPolicyKey(key) || !policyDefinitions[key].unit) return screen(context, '设置已失效。', [], 'ag');
  const input = text.trim().normalize('NFKC').replace(/,/g, '');
  const value = /^\d{1,9}$/.test(input) ? Number(input) : NaN;
  return validValue(key, value) ? saveRule(context, chat, key, value) : editNumber(context, chat, key, '请输入范围内的数字。');
}

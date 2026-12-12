import { button } from './telegram.ts';
import { one, saveAdminChange, stmt } from './storage.ts';
import { defaultPolicy, groupPolicyKeys, isPolicyKey, policyDefinitions, readPolicy, validValue, type PolicyKey } from './policy.ts';
import { editButtons, prompt, screen } from './ui.ts';

const sections: Record<string, { title: string; keys: readonly PolicyKey[] }> = {
  service: { title: '总开关与功能', keys: ['enabled', 'privateSummary', 'groupSummary', 'schedules', 'announcements', 'notice'] },
  density: { title: '群聊贡献与密度', keys: groupPolicyKeys },
  wording: { title: '字数与显示', keys: ['minText', 'maxInput', 'maxOutput', 'foldAfter', 'promptChars', 'announcementChars'] },
  sources: { title: '网页与附件开关', keys: ['web', 'images', 'audio', 'documents', 'textFiles'] },
  files: { title: '附件大小与时长', keys: ['webKb', 'imageMb', 'audioMb', 'audioMinutes', 'documentMb', 'textMb'] },
  timing: { title: '定时总结限额', keys: ['scheduleMin', 'scheduleMax', 'scheduleMessages', 'scheduleKb', 'sectionChars'] },
  pool: { title: 'API 与免费额度', keys: ['privatePool', 'aiPool', 'aiDaily', 'keysPerUser', 'shareRequests', 'shareTokens'] }
};

const routes = new Set(['limits', 'limitscat', 'limitsitem', 'limitsedit', 'limitsset', 'limitsreset']);
export const isPolicyRoute = (action: string) => routes.has(action);
export const backToPolicy = (key: string) => `limitsitem:${key}`;

function settingsCategory(key: PolicyKey) {
  return Object.keys(sections).find(category => sections[category].keys.includes(key));
}

export function displayValue(key: PolicyKey, value: number) {
  const definition = policyDefinitions[key];
  if (!definition.unit) return value ? '已开启' : '已关闭';
  if ((key === 'foldAfter' || key === 'aiDaily' || key === 'minText') && value === 0) return '已关闭';
  return `${value.toLocaleString('zh-CN')} ${definition.unit}`;
}

export function compatibleSchedule(env, key: PolicyKey, value: number) {
  if (key === 'scheduleMin') return { sql: "? <= COALESCE((SELECT value FROM bot_policy WHERE key='scheduleMax'),?)", args: [value, defaultPolicy(env).scheduleMax] };
  if (key === 'scheduleMax') return { sql: "? >= COALESCE((SELECT value FROM bot_policy WHERE key='scheduleMin'),?)", args: [value, defaultPolicy(env).scheduleMin] };
  return { sql: '1', args: [] };
}

async function saveValue(context, key: PolicyKey, value: number) {
  const { env, actor } = context;
  if (!validValue(key, value)) return editValue(context, key, '超出可设置范围。');
  const before = await one(env, 'SELECT value,version FROM bot_policy WHERE key=?', key);
  const previous = before?.value ?? defaultPolicy(env)[key];
  if (previous === value) return policyMenu(context, 'limitsitem', key);
  const guard = compatibleSchedule(env, key, value);
  const command = before ? stmt(env, `UPDATE bot_policy SET value=?,version=version+1 WHERE key=? AND version=? AND ${guard.sql}`, value, key, before.version, ...guard.args)
    : stmt(env, `INSERT OR IGNORE INTO bot_policy(key,value) SELECT ?,? WHERE ${guard.sql}`, key, value, ...guard.args);
  const audit = await saveAdminChange(env, actor, 'policy', key, { value: previous, version: (before?.version ?? 0) + 1 }, command);
  if (!audit) return screen(context, '未能保存。请检查最短间隔是否超过最长间隔，或刷新后再试。', [], backToPolicy(key));
  const scope = groupPolicyKeys.some(groupKey => groupKey === key) ? '已更新全局规则，继承此项的群聊会使用新值。' : '已对所有用户和群聊生效。';
  return screen(context, `${scope}\n${policyDefinitions[key].label} · ${displayValue(key, value)}`, [editButtons(`au:${audit}`, backToPolicy(key))], `limitscat:${settingsCategory(key)}`);
}

async function editValue(context, key: PolicyKey, note = '') {
  const definition = policyDefinitions[key];
  const intro = `发送一个数字来设置「${definition.label}」。\n范围 ${definition.min.toLocaleString('zh-CN')}–${definition.max.toLocaleString('zh-CN')} ${definition.unit}，例如 ${defaultPolicy(context.env)[key]}。`;
  return prompt(context, 'limits-number', { key }, `${note ? `${note}\n` : ''}${intro}`, backToPolicy(key));
}

export async function policyMenu(context, action: string, value: string) {
  if (action === 'limits') {
    const settings = await readPolicy(context.env);
    const cards = Object.entries(sections).map(([key, section]) => [button(section.title, `limitscat:${key}`)]);
    return screen(context, `全局开关与限制\n机器人服务 · ${displayValue('enabled', settings.enabled)}\n群聊贡献与密度规则可为单个群聊单独设置。`, cards, 'ad');
  }
  if (action === 'limitscat' && Object.hasOwn(sections, value)) {
    const settings = await readPolicy(context.env);
    const section = sections[value];
    return screen(context, section.title, section.keys.map(key => [button(`${policyDefinitions[key].label} · ${displayValue(key, settings[key])}`, backToPolicy(key))]), 'limits');
  }
  const [key, raw] = value.split('.');
  if (!isPolicyKey(key)) return policyMenu(context, 'limits', '');
  const def = policyDefinitions[key];
  if (action === 'limitsreset') return saveValue(context, key, defaultPolicy(context.env)[key]);
  if (action === 'limitsset' && /^[01]$/.test(raw ?? '') && !def.unit) return saveValue(context, key, Number(raw));
  if (action === 'limitsedit' && def.unit) return editValue(context, key);
  const settings = await readPolicy(context.env);
  const current = settings[key];
  const rows = def.unit ? [[button('修改数值', `limitsedit:${key}`)]] : [[button(current ? '确认关闭' : '确认开启', `limitsset:${key}.${current ? 0 : 1}`)]];
  if (current !== defaultPolicy(context.env)[key]) rows.push([button('恢复默认值', `limitsreset:${key}`)]);
  return screen(context, `${def.label}\n当前 · ${displayValue(key, current)}\n${def.detail}`, rows, `limitscat:${settingsCategory(key)}`);
}

export async function policyInput(context, session, text: string) {
  const key = session.data?.key;
  if (!isPolicyKey(key) || !policyDefinitions[key].unit) return policyMenu(context, 'limits', '');
  const input = text.trim().replace(/[,，]/g, '');
  return /^\d{1,9}$/.test(input) ? saveValue(context, key, Number(input)) : editValue(context, key, '请输入单个数字。');
}

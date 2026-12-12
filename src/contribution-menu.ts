import { id } from './security.ts';
import { changed, one, run, setSession, takeSession } from './storage.ts';
import { budgetWindow } from './models.ts';
import { botPolicy } from './policy.ts';
import { button } from './telegram.ts';
import { prompt, screen } from './ui.ts';

const unitNames = { requests: '次', tokens: 'Token' };
const settingsRoutes = new Set(['budget', 'budgetunit', 'budgettime', 'budgetcustom', 'budgetsave']);
export const isBudgetRoute = action => settingsRoutes.has(action);
export const budgetKeepsSession = action => ['budgettime', 'budgetcustom', 'budgetsave'].includes(action);
export const isBudgetInput = flow => flow === 'budget-amount' || flow === 'budget-hours';

export function capFor(env, unit: string) {
  const policy = botPolicy(env);
  return unit === 'tokens' ? policy.shareTokens : policy.shareRequests;
}

export function resetLabel(hours: number) {
  return hours ? `每 ${hours} 小时补满` : '每天北京时间 00:00 补满';
}

export async function contributionUsage(env, row) {
  const window = budgetWindow(row, Date.now());
  const cap = Math.min(row.cap, capFor(env, row.unit));
  const spent = (await one(env, 'SELECT used FROM usage_windows WHERE credential=? AND window=?', row.id, window.key))?.used ?? 0;
  return {
    amount: `${cap.toLocaleString('zh-CN')} ${unitNames[row.unit]}`,
    remaining: `${Math.max(0, cap - spent).toLocaleString('zh-CN')} ${unitNames[row.unit]}`,
    reset: resetLabel(row.reset_hours)
  };
}

const owned = (context, key: string) => one(context.env, 'SELECT * FROM credentials WHERE id=? AND owner=? AND provider<>\'custom\'', key, context.actor);

async function start(context, key: string, unit: string) {
  const row = await owned(context, key);
  if (!row) return screen(context, '这把 API Key 无法设置共享。', [], 'pool');
  if (!Object.hasOwn(unitNames, unit)) return screen(context,
    '设置贡献额度 · 第 1 步\n选择每个周期的计量方式。\n调用次数最容易估算。Token 按模型处理和生成的文字量计算。', [
      [button('按调用次数', `budgetunit:${key}.requests`)], [button('按 Token 用量', `budgetunit:${key}.tokens`)]
    ], `share:${key}`);
  const data = { key, unit, version: row.version };
  return amountPrompt(context, data);
}

function amountPrompt(context, data, invalid = false) {
  const example = data.unit === 'tokens' ? 20000 : 10;
  const maximum = capFor(context.env, data.unit);
  const quantity = data.unit === 'tokens' ? 'Token 数' : '调用次数';
  return prompt(context, 'budget-amount', data,
    `设置贡献额度 · 第 2 步\n${invalid ? '请按下面的范围重填。\n' : ''}发送每个周期愿意共享的${quantity}，只发一个数字，例如 ${Math.min(example, maximum)}。\n当前范围 1–${maximum.toLocaleString('zh-CN')} ${unitNames[data.unit]}。`, `budget:${data.key}`);
}

async function chooseReset(context, data) {
  const ticket = id().slice(0, 12);
  await setSession(context.env, context.actor, 'budget-reset', { ...data, ticket });
  return screen(context, '设置贡献额度 · 第 3 步\n额度用完后，什么时候补满？', [
    [button('每天 00:00（北京时间）', `budgettime:${ticket}.0`)],
    [button('每 1 小时', `budgettime:${ticket}.1`), button('每 6 小时', `budgettime:${ticket}.6`), button('每 24 小时', `budgettime:${ticket}.24`)],
    [button('填写其他小时数', `budgetcustom:${ticket}`)]
  ], `budget:${data.key}`);
}

async function confirmBudget(context, data, hours: number) {
  const ticket = id().slice(0, 12);
  await setSession(context.env, context.actor, 'budget-confirm', { ...data, hours, ticket });
  return screen(context, `确认贡献额度\n每个周期最多 ${data.cap.toLocaleString('zh-CN')} ${unitNames[data.unit]}\n${resetLabel(hours)}`, [
    [button('确认保存', `budgetsave:${ticket}`)]
  ], `budget:${data.key}`);
}

export async function budgetInput(context, session, text: string) {
  const data = session.data;
  const input = text.trim().normalize('NFKC').replace(/,/g, '');
  const value = /^\d{1,9}$/.test(input) ? Number(input) : 0;
  if (session.view === 'budget-amount') {
    if (value < 1 || value > capFor(context.env, data.unit)) return amountPrompt(context, data, true);
    return chooseReset(context, { ...data, cap: value });
  }
  if (value < 1 || value > 720) return prompt(context, 'budget-hours', data, '只需发送 1 到 720 之间的小时数，例如 12。', `budget:${data.key}`);
  return confirmBudget(context, data, value);
}

export async function budgetMenu(context, action: string, value: string) {
  const [part, choice] = value.split('.');
  if (!budgetKeepsSession(action)) return start(context, part, choice);
  const { env, actor } = context;
  const session = await takeSession(env, actor);
  const expected = action === 'budgetsave' ? 'budget-confirm' : 'budget-reset';
  if (!session || session.view !== expected || session.data.ticket !== part) return screen(context, '设置步骤已失效，请重新打开贡献额度。', [], 'pool');
  const data = session.data;
  if (action === 'budgetcustom') return prompt(context, 'budget-hours', data, '想每隔几小时补满？只发一个数字，例如 12。范围 1–720 小时。', `budget:${data.key}`);
  if (action === 'budgettime') return ['0', '1', '6', '24'].includes(choice) ? confirmBudget(context, data, Number(choice)) : chooseReset(context, data);
  const row = await owned(context, data.key);
  if (!row || row.version !== data.version || data.cap > capFor(env, data.unit)) return screen(context, '凭据或限额规则有变化，请重新设置。', [], `share:${data.key}`);
  const result = await run(env, `UPDATE credentials SET unit=?,cap=?,anchor=CASE WHEN reset_hours<>? THEN ? ELSE anchor END,
    reset_hours=?,version=version+1 WHERE id=? AND owner=? AND version=?`, data.unit, data.cap, data.hours, Date.now(), data.hours, data.key, actor, row.version);
  return screen(context, changed(result) ? `贡献额度已保存。\n每个周期最多 ${data.cap.toLocaleString('zh-CN')} ${unitNames[data.unit]}，${resetLabel(data.hours)}。` : '凭据状态有变化，请重新设置。', [], `share:${data.key}`);
}

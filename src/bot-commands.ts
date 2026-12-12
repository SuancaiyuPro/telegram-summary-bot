import { claimRuntimeTask, one, run } from './storage.ts';
import { telegram } from './telegram.ts';

const commands = {
  start: { command: 'start', description: '开始使用机器人' },
  menu: { command: 'menu', description: '打开主菜单' },
  sum: { command: 'sum', description: '回复或引用一条消息并总结' },
  cancel: { command: 'cancel', description: '取消当前操作' },
  setup: { command: 'setup', description: '接入群聊定时总结（群管理员）' }
};
const privateCommands = [commands.menu, commands.sum, commands.start, commands.cancel];
const scopes = {
  default: privateCommands,
  all_private_chats: privateCommands,
  all_group_chats: [commands.sum],
  all_chat_administrators: [commands.sum, commands.setup]
};
// Change the revision when an existing installation needs a new command list.
const revision = 'telegram-commands-v1';

export async function commandsReady(env) {
  return Boolean(await one(env, "SELECT 1 FROM runtime_state WHERE name=? AND value='verified'", revision));
}

async function updateScope(env, type: string, commands, language: string) {
  const scope = { scope: { type }, ...(language ? { language_code: language } : {}) };
  if (await telegram(env, 'setMyCommands', { ...scope, commands }) !== true) return false;
  const actual = await telegram(env, 'getMyCommands', scope);
  return Array.isArray(actual) && actual.length === commands.length && commands.every((entry, index) =>
    entry.command === actual[index].command && entry.description === actual[index].description);
}

export async function syncBotCommands(env, now: number) {
  if (env.SYNC_BOT_COMMANDS !== '1' || !env.BOT_TOKEN || await commandsReady(env)) return;
  if (!await claimRuntimeTask(env, `${revision}-lease`, now, 2 * 60000)) return;
  const bot = await telegram(env, 'getMe', {});
  if (bot.username?.toLowerCase() !== env.BOT_USERNAME?.toLowerCase()) return;

  for (const language of ['', 'zh']) {
    const verified = await Promise.all(Object.entries(scopes).map(([type, commands]) => updateScope(env, type, commands, language)));
    if (!verified.every(Boolean)) return;
  }
  if (await telegram(env, 'setChatMenuButton', { menu_button: { type: 'commands' } }) !== true) return;
  const menu = await telegram(env, 'getChatMenuButton', {});
  if (menu.type === 'commands') await run(env, 'INSERT OR IGNORE INTO runtime_state VALUES(?,?)', revision, 'verified');
}

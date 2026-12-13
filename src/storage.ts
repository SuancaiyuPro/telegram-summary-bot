import { id, openSeal, seal, tag } from './security.ts';

export const stmt = (env, sql: string, ...args) => env.DB.prepare(sql).bind(...args);
export const one = (env, sql: string, ...args) => stmt(env, sql, ...args).first();
export const all = async (env, sql: string, ...args) => (await stmt(env, sql, ...args).all()).results;
export const run = (env, sql: string, ...args) => stmt(env, sql, ...args).run();
export const changed = result => result?.meta?.changes === 1;

export async function saveAdminChange(env, actor: string, kind: string, target: string, old, command) {
  const action = id();
  const sealed = await seal(env, 'change', action, old);
  const [result] = await env.DB.batch([command,
    stmt(env, 'INSERT INTO changes(id,actor,kind,target,sealed,expires) SELECT ?,?,?,?,?,? WHERE changes()=1', action, actor, kind, target, sealed, Date.now() + 47 * 3600000)
  ]);
  return changed(result) ? action : null;
}

export async function claimRuntimeTask(env, key: string, now: number, interval: number) {
  return one(env, `INSERT INTO runtime_state VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value
    WHERE CAST(runtime_state.value AS INTEGER) <= ? RETURNING name`, key, String(now), now - interval);
}

export function telegramId(value) {
  const text = String(value ?? '');
  if (!/^-?[1-9]\d{0,15}$/.test(text) || !Number.isSafeInteger(Number(text))) return null;
  return text;
}

export const chatTag = async (env, value) => (await tag(env, 'chat', value)).slice(0, 48);

export async function rememberPerson(env, person, started = false) {
  const raw = telegramId(person.id);
  const personId = await tag(env, 'person', raw);
  const username = typeof person.username === 'string' ? person.username.slice(0, 64) : null;
  const usernameTag = username ? await tag(env, 'username', username.toLowerCase()) : null;
  const identity = await seal(env, 'person', personId, { id: raw, username, name: [person.first_name, person.last_name].filter(Boolean).join(' ').slice(0, 128) });
  const writes = [];
  if (usernameTag) writes.push(stmt(env, 'UPDATE people SET username_tag=NULL WHERE username_tag=? AND id<>?', usernameTag, personId));
  writes.push(stmt(env, `INSERT INTO people(id,identity,username_tag,started) VALUES(?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET identity=excluded.identity,username_tag=excluded.username_tag,started=max(people.started,excluded.started)`, personId, identity, usernameTag, Number(started)));
  await env.DB.batch(writes);
  return personId;
}

export async function identifyChat(env, chat, present?: boolean) {
  const raw = telegramId(chat.id);
  const chatId = await chatTag(env, raw);
  const identity = await seal(env, 'chat', chatId, { id: raw, title: String(chat.title ?? '群聊').slice(0, 150) });
  await run(env, `INSERT INTO chats(id,identity,present) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET identity=excluded.identity${present === undefined ? '' : ',present=excluded.present'}`, chatId, identity, Number(present !== false));
  return chatId;
}

export async function identityOf(env, kind: 'person' | 'chat', identifier: string) {
  const row = await one(env, `SELECT identity FROM ${kind === 'person' ? 'people' : 'chats'} WHERE id=?`, identifier);
  return row ? openSeal(env, kind, identifier, row.identity) : null;
}

export async function setSession(env, owner: string, view: string, data = null) {
  const sealed = data === null ? null : await seal(env, 'session', owner, data);
  await run(env, 'INSERT INTO sessions VALUES(?,?,?,?) ON CONFLICT(owner) DO UPDATE SET view=excluded.view,sealed=excluded.sealed,expires=excluded.expires', owner, view, sealed, Date.now() + 20 * 60_000);
}

export async function takeSession(env, owner: string) {
  const row = await one(env, `DELETE FROM sessions WHERE owner=? AND expires>? AND view<>'menu' RETURNING view,sealed`, owner, Date.now());
  if (!row) return null;
  return { view: row.view, data: row.sealed ? await openSeal(env, 'session', owner, row.sealed) : null };
}

export async function newForm(env, owner: string, credential: string | null = null) {
  const token = id();
  await run(env, 'INSERT INTO forms(id,owner,expires,credential) VALUES(?,?,?,?)', await tag(env, 'form', token), owner, Date.now() + 10 * 60_000, credential);
  return token;
}

export async function roleOf(env, owner: string) {
  if (env.SUPER_ADMIN_ID && owner === await tag(env, 'person', env.SUPER_ADMIN_ID)) return 'super';
  return (await one(env, 'SELECT admin FROM people WHERE id=?', owner))?.admin ? 'admin' : 'user';
}

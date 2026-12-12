import { authenticateWebApp, id, readJson, seal, tag } from './security.ts';
import { changed, newForm, stmt } from './storage.ts';
import { providers } from './models.ts';
import { readPolicy } from './policy.ts';
import { balancePath, customBaseUrl, modelIdPattern } from './api-endpoints.ts';

const headers = {
  'Cache-Control': 'no-store, max-age=0', 'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'none'; script-src 'self' https://telegram.org; connect-src 'self'; style-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors https://web.telegram.org https://*.telegram.org"
};

const html = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>添加 API Key</title><link rel="stylesheet" href="/key.css"><script src="https://telegram.org/js/telegram-web-app.js" defer></script><script src="/key.js" defer></script><main><h1>添加 API Key</h1><form id="intake" autocomplete="off"><label>服务商<select id="provider">${Object.entries(providers).map(([id, p]) => `<option value="${id}">${p.label}</option>`).join('')}</select></label><label>名称<input id="label" maxlength="32" placeholder="可选，例如：我的总结模型"></label><fieldset id="custom" hidden><legend>自定义中转站</legend><p>仅填你信任的公开 HTTPS 地址。此凭据仅供你自己使用，Key 会随请求发送给这个站点。</p><label>Base URL<input id="base" type="url" maxlength="360" placeholder="https://relay.example.org/v1" spellcheck="false"></label><label>余额接口路径<input id="balance" maxlength="180" placeholder="可选，例如 /api/balance" spellcheck="false"></label></fieldset><label>模型 ID<input id="model" maxlength="120" placeholder="可选，保存后也可以从模型列表选择"></label><label>API Key<input id="key" type="password" autocomplete="new-password" required maxlength="512" spellcheck="false" autocapitalize="off"></label><button type="submit" disabled>加密保存</button></form><p id="status" role="status" aria-live="polite"></p></main></html>`;

const css = `:root{color-scheme:light dark;font:16px system-ui;color:var(--tg-theme-text-color,CanvasText);background:var(--tg-theme-bg-color,Canvas)}body{margin:0}main{max-width:32rem;margin:auto;padding:1.25rem}h1{font-size:1.35rem}label{display:grid;gap:.4rem;margin:1rem 0}input,select,button{font:inherit;box-sizing:border-box;min-height:2.75rem;padding:.55rem;border:1px solid GrayText;border-radius:.5rem}button{width:100%;background:#145ea8;color:#fff}button:disabled{opacity:.55}p{line-height:1.5}`;

const js = `const app = window.Telegram?.WebApp;
const form = document.querySelector('#intake');
const status = document.querySelector('#status');
const submit = form.querySelector('button');
const token = new URL(location.href).searchParams.get('s');
const provider = document.querySelector('#provider');
const base = document.querySelector('#base');
const balance = document.querySelector('#balance');
function updateCustom() {
  const custom = provider.value === 'custom';
  document.querySelector('#custom').hidden = !custom;
  base.required = custom;
  base.disabled = balance.disabled = !custom;
}
provider.addEventListener('change', updateCustom);
updateCustom();
app?.ready();
if (app?.initData && /^[a-f0-9]{32}$/.test(token || '')) submit.disabled = false;
else status.textContent = '请从机器人的私聊菜单重新打开此页面。';
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submit.disabled) return;
  submit.disabled = true;
  status.textContent = '正在保存…';
  const keyField = document.querySelector('#key');
  const body = JSON.stringify({ token, initData: app.initData, key: keyField.value,
    provider: provider.value, label: document.querySelector('#label').value, model: document.querySelector('#model').value,
    baseUrl: provider.value === 'custom' ? base.value.trim() : '', balancePath: provider.value === 'custom' ? balance.value.trim() : '' });
  keyField.value = '';
  try {
    const response = await fetch('/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, cache: 'no-store' });
    if (!response.ok) {
      status.textContent = response.status === 400 ? '请检查输入格式后重新输入 Key。' : '链接已失效、凭据已达上限或服务暂不可用。请回到机器人查看 API 列表。';
      submit.disabled = response.status !== 400;
      return;
    }
    form.reset();
    updateCustom();
    status.textContent = '已加密保存。返回机器人菜单查看 API。';
  } catch {
    status.textContent = '网络请求失败。请回到机器人确认是否保存成功。';
  }
});`;

function response(body, type: string, status = 200) {
  return new Response(body, { status, headers: { ...headers, 'Content-Type': type } });
}

export async function formButton(env, owner: string) {
  const origin = new URL(env.PUBLIC_ORIGIN);
  if (origin.protocol !== 'https:' || origin.origin !== env.PUBLIC_ORIGIN) throw new Error('invalid_public_origin');
  const token = await newForm(env, owner);
  return { text: '打开安全录入表单', web_app: { url: `${origin.origin}/key?s=${token}` } };
}

const invalid = () => response('invalid', 'text/plain', 400);
export async function intake(request: Request, env, path: string) {
  if (request.method === 'GET') {
    if (path === '/key.js') return response(js, 'application/javascript; charset=utf-8');
    if (path === '/key.css') return response(css, 'text/css; charset=utf-8');
    return response(html, 'text/html; charset=utf-8');
  }
  if (request.method !== 'POST' || path !== '/key') return new Response(null, { status: 405 });
  if (request.headers.get('Origin') !== env.PUBLIC_ORIGIN || !/^application\/json(?:;|$)/i.test(request.headers.get('Content-Type') ?? '')) return response('denied', 'text/plain', 403);
  const body = await readJson(request, 10_000);
  if (!body || typeof body !== 'object') return invalid();
  const { token, initData, key, provider, label, model, baseUrl = '', balancePath: suppliedBalance = '' } = body;
  if (typeof token !== 'string' || !/^[a-f0-9]{32}$/.test(token) || typeof key !== 'string' || !/^[!-~]{8,512}$/.test(key) ||
      typeof provider !== 'string' || !Object.hasOwn(providers, provider) || typeof label !== 'string' || label.length > 32 ||
      typeof model !== 'string' || label.includes(key) || model.includes(key) || (model && !modelIdPattern.test(model))) return invalid();
  const custom = provider === 'custom' ? customBaseUrl(baseUrl, env.PUBLIC_ORIGIN) : null;
  if (provider === 'custom' && (!custom || custom.includes(key) || typeof suppliedBalance !== 'string' ||
      suppliedBalance && (!balancePath(suppliedBalance) || suppliedBalance.includes(key)))) return invalid();
  const userId = await authenticateWebApp(env, initData);
  if (!userId) return response('denied', 'text/plain', 403);
  const maxKeys = (await readPolicy(env)).keysPerUser;
  const [owner, form] = await Promise.all([tag(env, 'person', userId), tag(env, 'form', token)]);
  const identifier = id();
  const sealed = await seal(env, 'credential', identifier, { key, label: label.trim(), model: model || providers[provider].defaultModel,
    ...(custom ? { baseUrl: custom, balancePath: suppliedBalance } : {}) });
  const now = Date.now();
  const [inserted] = await env.DB.batch([
    stmt(env, `INSERT INTO credentials(id,owner,provider,sealed,anchor,preferred)
      SELECT ?,owner,?,?,?,NOT EXISTS(SELECT 1 FROM credentials WHERE owner=?) FROM forms
      WHERE id=? AND owner=? AND expires>? AND (SELECT count(*) FROM credentials WHERE owner=?)<?`, identifier, provider, sealed, now, owner, form, owner, now, owner, maxKeys),
    stmt(env, 'DELETE FROM forms WHERE id=? AND owner=?', form, owner)
  ]);
  return response(changed(inserted) ? 'saved' : 'expired', 'text/plain', changed(inserted) ? 201 : 409);
}

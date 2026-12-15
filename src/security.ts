const encoder = new TextEncoder();
const decoder = new TextDecoder();
const materials = new WeakMap();
export const secretBindings = Symbol('secret-bindings');

export const utf8 = (value: string) => encoder.encode(value);
export const id = () => crypto.randomUUID().replaceAll('-', '');
export const hex = (value: ArrayBuffer) => Array.from(new Uint8Array(value), x => x.toString(16).padStart(2, '0')).join('');

function from64(value: string) {
  return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}

export function base64(value: ArrayBuffer | Uint8Array) {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 24576) chunks.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 24576))));
  return chunks.join('');
}

function keys(env) {
  env = env[secretBindings] ?? env;
  if (!materials.has(env)) {
    materials.set(env, loadKeys(env).catch(error => {
      materials.delete(env);
      throw error;
    }));
  }
  return materials.get(env);
}

async function loadKeys(env) {
  const versions = env.DATA_KEYS ? JSON.parse(env.DATA_KEYS) : {};
  for (const [name, value] of Object.entries(env)) {
    const match = /^DATA_KEY_(V[1-9]\d{0,10})$/.exec(name);
    if (match) versions[match[1].toLowerCase()] = value;
  }
  const active = env.DATA_KEY_VERSION;
  const index = from64(env.LOOKUP_KEY);
  if (!/^[a-zA-Z0-9_-]{1,20}$/.test(active) || index.length !== 32 || !Object.hasOwn(versions, active)) {
    throw new Error('invalid_crypto_config');
  }
  const encryption = new Map();
  for (const [version, encoded] of Object.entries(versions)) {
    const bytes = from64(String(encoded));
    if (!/^[a-zA-Z0-9_-]{1,20}$/.test(version) || bytes.length !== 32 || bytes.every((byte, i) => byte === index[i])) {
      throw new Error('invalid_crypto_config');
    }
    encryption.set(version, await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']));
  }
  return { active, encryption, index: await crypto.subtle.importKey('raw', index, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']) };
}

export async function seal(env, purpose: string, record: string, value) {
  const { active, encryption } = await keys(env);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: utf8(JSON.stringify([purpose, record, active])) }, encryption.get(active), utf8(JSON.stringify(value)));
  return `${active}.${base64(nonce)}.${base64(ciphertext)}`;
}

export async function openSeal(env, purpose: string, record: string, sealed: string) {
  const { encryption } = await keys(env);
  const [version, nonce, ciphertext, extra] = sealed.split('.');
  if (extra || !encryption.has(version) || !nonce || !ciphertext) throw new Error('invalid_ciphertext');
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: from64(nonce), additionalData: utf8(JSON.stringify([purpose, record, version])) }, encryption.get(version), from64(ciphertext));
  return JSON.parse(decoder.decode(plaintext));
}

export async function tag(env, purpose: string, value: string | number) {
  const { index } = await keys(env);
  return hex(await crypto.subtle.sign('HMAC', index, utf8(JSON.stringify([purpose, String(value)]))));
}

export async function equalText(first: string, second: string) {
  if (typeof first !== 'string' || typeof second !== 'string' || first.length > 256 || second.length > 256) return false;
  const [a, b] = await Promise.all([first, second].map(value => crypto.subtle.digest('SHA-256', utf8(value))));
  if ('timingSafeEqual' in crypto.subtle) return crypto.subtle.timingSafeEqual(a, b);
  const bytes = new Uint8Array(b);
  return new Uint8Array(a).reduce((diff, byte, i) => diff | (byte ^ bytes[i]), 0) === 0;
}

async function hmac(key: Uint8Array | ArrayBuffer, value: string) {
  const imported = await crypto.subtle.importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return crypto.subtle.sign('HMAC', imported, utf8(value));
}

export async function authenticateWebApp(env, data: string, now = Date.now()) {
  if (typeof data !== 'string' || data.length > 6000 || !env.BOT_TOKEN) return null;
  const params = new URLSearchParams(data);
  if (new Set(params.keys()).size !== [...params.keys()].length) return null;
  const signature = params.get('hash');
  if (!/^[a-f0-9]{64}$/.test(signature ?? '')) return null;
  params.delete('hash');
  params.sort();
  const payload = [...params].map(([name, value]) => `${name}=${value}`).join('\n');
  const signingKey = await hmac(utf8('WebAppData'), env.BOT_TOKEN);
  if (!await equalText(hex(await hmac(signingKey, payload)), signature)) return null;
  const time = Number(params.get('auth_date')) * 1000;
  if (!Number.isSafeInteger(time) || time < now - 10 * 60_000 || time > now + 30_000) return null;
  try {
    const user = JSON.parse(params.get('user') ?? '{}');
    return Number.isSafeInteger(user.id) && user.id > 0 ? user.id : null;
  } catch {
    return null;
  }
}

export async function readJson(request: Request | Response, limit: number) {
  if (Number(request.headers.get('Content-Length')) > limit || !request.body) return null;
  const stream = request.body.getReader();
  const requestDecoder = new TextDecoder('utf-8', { fatal: true });
  let total = 0;
  const parts = [];
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await stream.cancel();
        return null;
      }
      parts.push(requestDecoder.decode(value, { stream: true }));
    }
    return JSON.parse(parts.join('') + requestDecoder.decode());
  } catch {
    return null;
  }
}

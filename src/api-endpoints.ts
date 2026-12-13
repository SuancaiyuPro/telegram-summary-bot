export const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,119}$/;

const forbiddenHeader = /^(?:host|connection|keep-alive|transfer-encoding|content-length|content-type|content-encoding|expect|te|trailer|upgrade|cookie|origin|referer|forwarded|via|x-real-ip|x-host|x-http-method-override|range|accept-encoding|cdn-loop)$|^(?:cf-|proxy-|sec-|x-forwarded-|x-original-|x-rewrite-)/i;

export function parseRequestHeaders(input: string) {
  if (typeof input !== 'string' || input.length > 3000) return null;
  const lines = input.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length > 12) return null;
  const entries: Record<string, string> = Object.create(null);
  for (const line of lines) {
    const pair = /^([a-zA-Z][a-zA-Z0-9-]{0,63})\s*:\s*([ -~]{1,1024})$/.exec(line);
    if (!pair) return null;
    const name = pair[1].toLowerCase();
    if (forbiddenHeader.test(name) || Object.hasOwn(entries, name)) return null;
    entries[name] = pair[2];
  }
  return entries;
}

const reservedHost = /(?:^|\.)(?:localhost|local|internal|intranet|lan|corp|home\.arpa|onion|invalid|test|t\.me|telegram\.me|telegram\.dog|telegram\.org)$/i;

export function customBaseUrl(value: string, workerOrigin?: string) {
  if (typeof value !== 'string' || value.length > 360) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.replace(/\.$/, '');
    const workerHost = URL.parse(workerOrigin ?? '')?.hostname.replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.port ||
        !host.includes('.') || !/^[a-z0-9.-]+$/i.test(host) || /^[\d.]+$/.test(host) || reservedHost.test(host) ||
        workerHost && (host === workerHost || host.endsWith(`-${workerHost}`))) return null;
    const path = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
    return url.origin + (path || '/v1');
  } catch {
    return null;
  }
}

export function balancePath(value: string) {
  return typeof value === 'string' && /^\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+$/.test(value) && value.length <= 180 &&
    !value.split('/').some(part => part === '.' || part === '..');
}

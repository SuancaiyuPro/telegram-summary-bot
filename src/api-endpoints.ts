export const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]{0,119}$/;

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

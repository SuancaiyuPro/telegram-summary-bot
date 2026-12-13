const sourceLabel = /^[\s▎▌▏|>]*(?:source|原文(?:链接)?|阅读全文)\s*[:：]?$/iu;
const visibleUrl = /https?:\/\/[^\s<>"'，。！？；）】]+/giu;
const redirects = new Set([301, 302, 303, 307, 308]);
const pageLimit = 768 * 1024;

export function publicArticleUrl(value: string, base?: URL) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    let url = new URL(value, base);
    if (url.hostname === 't.me' && url.pathname === '/iv') url = new URL(url.searchParams.get('url') ?? '');
    const host = url.hostname.replace(/\.$/, '');
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !host.includes('.') ||
        !/^[\da-z.-]+$/i.test(host) || /^[\d.]+$/.test(host) ||
        /(?:^|\.)(?:localhost|local|internal|intranet|lan|corp|home\.arpa|onion|invalid|test|t\.me|telegram\.me|telegram\.dog|telegram\.org|workers\.dev)$/i.test(host)) return null;
    url.hash = '';
    return url;
  } catch {
    return null;
  }
}

export function articleReference(text: string, entities = [], preview = undefined, markup = undefined) {
  const candidates = [];
  for (const entity of entities ?? []) {
    if (entity.type !== 'url' && entity.type !== 'text_link') continue;
    const label = text.slice(entity.offset, entity.offset + entity.length);
    const value = entity.type === 'text_link' ? entity.url : /^https?:/i.test(label) ? label : `https://${label}`;
    candidates.push({ value, rank: sourceLabel.test(label) ? 0 : 2 });
  }
  for (const row of markup?.inline_keyboard ?? []) {
    for (const button of row) if (button.url && sourceLabel.test(button.text)) candidates.push({ value: button.url, rank: 0 });
  }
  if (preview?.url && !preview.is_disabled) candidates.push({ value: preview.url, rank: 1 });
  for (const match of text.matchAll(visibleUrl)) candidates.push({ value: match[0].replace(/[.,;!?):]+$/, ''), rank: 3 });
  if (!candidates.length) return null;

  const remaining = text.replace(visibleUrl, '').split(/\r?\n/).map(line => line.trim()).filter(line => line && !sourceLabel.test(line));
  const articleOnly = remaining.length === 0 || candidates.some(({ rank }) => rank === 0) && remaining.join(' ').length < 20 ||
    (entities ?? []).some(entity => entity.type === 'text_link' && text.slice(entity.offset, entity.offset + entity.length).trim() === text.trim());
  const raw = candidates.sort((a, b) => a.rank - b.rank)[0].value;
  const url = publicArticleUrl(typeof raw === 'string' ? raw.replace(/^http:\/\//i, 'https://') : raw);
  return { url: url?.href ?? null, only: articleOnly };
}

export async function boundedBody(response: Response, limit: number, error: Error) {
  if (!response.body || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw error;
  }
  let size = 0;
  const bounded = response.body.pipeThrough(new TransformStream({ transform(chunk, controller) {
    size += chunk.byteLength;
    if (size > limit) throw error;
    controller.enqueue(chunk);
  } }));
  return new Response(bounded).arrayBuffer();
}

function normalizeHtmlText(value: string) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ' };
  return value.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (original, entity) => {
    if (entity[0] !== '#') return named[entity.toLowerCase()];
    const hex = entity[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : original;
  }).replace(/[^\S\n]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

async function extractArticle(bytes: ArrayBuffer, mime: string) {
  let depth = 0;
  let all = '';
  let preferred = '';
  const append = (text: string) => {
    if (all.length < 16000) all += text.slice(0, 16000 - all.length);
    if (depth && preferred.length < 16000) preferred += text.slice(0, 16000 - preferred.length);
  };
  const html = new Response(bytes, { headers: { 'content-type': mime } });
  const cleaned = new HTMLRewriter().on('head,script,style,noscript,nav,footer,aside,form,iframe,svg,dialog,template,[hidden],[aria-hidden=true]', {
    element(element) { element.remove(); }
  }).transform(html);
  const result = new HTMLRewriter().on('article,main,[role=main],#js_content,.tl_article_content,.RichText,.Post-RichTextContainer', {
    element(element) {
      depth++;
      element.onEndTag(() => { append('\n'); depth--; });
    }
  }).on('h1,h2,h3,h4,p,li,blockquote,br', { element() { append('\n'); } })
    .onDocument({ text(chunk) { if (!chunk.removed) append(chunk.text); } }).transform(cleaned);
  await result.arrayBuffer();
  return normalizeHtmlText(preferred) || normalizeHtmlText(all);
}

export async function readArticle(value: string, limit = pageLimit) {
  let url = publicArticleUrl(value);
  const signal = AbortSignal.timeout(12000);
  for (let hop = 0; url && hop < 4; hop++) {
    const response = await fetch(url, { redirect: 'manual', signal, cache: 'no-store',
      headers: { accept: 'text/html, application/xhtml+xml, text/plain;q=0.8' } });
    if (redirects.has(response.status)) {
      await response.body?.cancel();
      url = publicArticleUrl(response.headers.get('location'), url);
      continue;
    }
    const mime = response.headers.get('content-type') ?? '';
    const type = mime.split(';')[0].trim().toLowerCase();
    if (!response.ok || !['text/html', 'application/xhtml+xml', 'text/plain'].includes(type)) {
      await response.body?.cancel();
      if ([408, 429, 502, 503, 504].includes(response.status)) throw Object.assign(new Error('article_temporarily_unavailable'), { code: response.status });
      return '';
    }
    const bytes = await boundedBody(response, limit, new Error('article_size_limit'));
    return type === 'text/plain' ? new TextDecoder().decode(bytes).trim() : extractArticle(bytes, mime);
  }
  return '';
}

const SOURCE_LABEL = /^[\s▎▌▏|>]*(?:source|原文(?:链接)?|阅读全文)\s*[:：]?$/iu;
const VISIBLE_URL = /https?:\/\/[^\s<>"'，。！？；）】]+/giu;
const PAGE_LIMIT = 768 * 1024;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function publicArticleUrl(value, base) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let url;
  try {
    url = new URL(value, base);
    if (url.hostname === "t.me" && url.pathname === "/iv") {
      url = new URL(url.searchParams.get("url") ?? "");
    }
  } catch {
    return null;
  }
  const host = url.hostname.replace(/\.$/, "");
  if (
    url.protocol !== "https:" || url.port || url.username || url.password ||
    !host.includes(".") || /^[\d.]+$/.test(host) || host.startsWith("[") ||
    /(?:^|\.)(?:localhost|local|internal|home\.arpa|onion|invalid|test)$/i.test(host) ||
    /(?:^|\.)(?:t\.me|telegram\.me|telegram\.dog|telegram\.org|workers\.dev)$/i.test(host)
  ) return null;
  url.hash = "";
  return url;
}

export function articleReference(text, entities = [], preview, markup) {
  const links = [];
  for (const entity of entities ?? []) {
    if (entity.type !== "url" && entity.type !== "text_link") continue;
    const label = text.slice(entity.offset, entity.offset + entity.length);
    const value = entity.type === "text_link" ? entity.url : /^https?:/i.test(label) ? label : "https://" + label;
    links.push({ value, priority: SOURCE_LABEL.test(label) ? 0 : 2 });
  }
  for (const row of markup?.inline_keyboard ?? []) {
    for (const button of row) {
      if (button.url && SOURCE_LABEL.test(button.text)) links.push({ value: button.url, priority: 0 });
    }
  }
  if (preview?.url) links.push({ value: preview.url, priority: 1 });
  for (const match of text.matchAll(VISIBLE_URL)) {
    links.push({ value: match[0].replace(/[.,;!?):]+$/, ""), priority: 3 });
  }
  const cleaned = text
    .replace(VISIBLE_URL, "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const hasSourceLabel = cleaned.some((line) => SOURCE_LABEL.test(line));
  const remaining = cleaned.filter((line) => !SOURCE_LABEL.test(line));
  const hasLinkLine = text.split(/\r?\n/).some((line) => /^\s*https?:\/\/\S+\s*$/i.test(line));
  const linkedHeadline = (entities ?? []).some((entity) =>
    entity.type === "text_link" && text.slice(entity.offset, entity.offset + entity.length).trim() === text.trim(),
  );
  const only = remaining.length === 0 ||
    ((hasSourceLabel || hasLinkLine || linkedHeadline) && remaining.length === 1 && remaining[0].length <= 200);
  if (!hasSourceLabel && !only && !links.some(({ priority }) => priority === 0)) return null;
  const url = links.sort((a, b) => a.priority - b.priority)
    .map(({ value }) => publicArticleUrl(value))
    .find(Boolean)?.href ?? null;
  return links.length || hasSourceLabel ? { url, only } : null;
}

function boundedPage(response) {
  if (!response.body || Number(response.headers.get("content-length")) > PAGE_LIMIT) {
    throw new Error("Page body unavailable or too large");
  }
  let size = 0;
  return response.body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      size += chunk.byteLength;
      if (size > PAGE_LIMIT) throw new Error("Page too large");
      controller.enqueue(chunk);
    },
  }));
}

function normalizeHtmlText(text) {
  const namedEntities = { amp: "&", quot: '"', apos: "'", lt: "<", gt: ">", nbsp: " " };
  return text.replace(/&(amp|quot|apos|lt|gt|nbsp|#\d{1,7}|#x[\da-f]{1,6});/gi, (match, entity) => {
    if (entity[0] !== "#") return namedEntities[entity.toLowerCase()];
    const hex = entity[1]?.toLowerCase() === "x";
    const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
    return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
  }).replace(/[^\S\n]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
}

async function extractArticle(body) {
  let insideContent = 0;
  let all = "";
  let preferred = "";
  const append = (text) => {
    if (all.length < 16_000) all += text;
    if (insideContent && preferred.length < 16_000) preferred += text;
  };
  const ignored = "head, script, style, noscript, nav, footer, aside, form, iframe, svg, dialog, template, [role=dialog], [hidden], [aria-hidden=true]";
  const content = "article, main, [role=main], #js_content, .RichText, .Post-RichTextContainer";
  const blocks = "h1, h2, h3, h4, p, li, blockquote, br";
  const html = new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
  const cleaned = new HTMLRewriter()
    .on(ignored, { element(element) { element.remove(); } })
    .transform(html);
  const transformed = new HTMLRewriter()
    .on(content, {
      element(element) {
        insideContent++;
        element.onEndTag(() => { append("\n"); insideContent--; });
      },
    })
    .on(blocks, { element() { append("\n"); } })
    .onDocument({ text(chunk) { if (!chunk.removed) append(chunk.text); } })
    .transform(cleaned);
  await transformed.arrayBuffer();
  const preferredText = normalizeHtmlText(preferred);
  return preferredText.length >= 80 ? preferredText : normalizeHtmlText(all);
}

export async function readArticle(value) {
  const signal = AbortSignal.timeout(12_000);
  let url = publicArticleUrl(value);
  for (let hop = 0; url && hop <= 3; hop++) {
    const response = await fetch(url, {
      redirect: "manual",
      signal,
      headers: { accept: "text/html, application/xhtml+xml, text/plain;q=0.8" },
    });
    if (REDIRECTS.has(response.status)) {
      await response.body?.cancel();
      url = publicArticleUrl(response.headers.get("location"), url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return "";
    }
    const type = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
    let text;
    if (type === "text/html" || type === "application/xhtml+xml") {
      text = await extractArticle(boundedPage(response));
    } else if (type === "text/plain") {
      text = (await new Response(boundedPage(response)).text()).trim();
    } else {
      await response.body?.cancel();
      return "";
    }
    return text.length >= 80 ? text : "";
  }
  return "";
}

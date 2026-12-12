import wasm from "@mtcute/wasm/mtcute.wasm";
import { publicArticleUrl } from "./article.js";
import { createInstantViewClient, fetchInstantViewPage } from "./instant-view-client.js";
import { instantViewText } from "./instant-view-text.js";

export function instantViewReader(secret, privateUserId) {
  if (!secret || !Number.isSafeInteger(privateUserId)) return undefined;
  let config;
  try {
    config = JSON.parse(secret);
  } catch {
    return undefined;
  }
  if (config?.ownerId !== privateUserId || !Number.isSafeInteger(config.apiId) || config.apiId <= 0 ||
      typeof config.session !== "string" || !config.session) return undefined;

  return async (value) => {
    const url = publicArticleUrl(value);
    if (!url) return "";
    const client = createInstantViewClient(config.apiId, wasm);
    const controller = new AbortController();
    let timer;
    try {
      await client.importSession(config.session);
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("Instant View request timed out"));
        }, 10_000);
      });
      const page = await Promise.race([fetchInstantViewPage(client, url.href, controller.signal), deadline]);
      return instantViewText(page);
    } finally {
      clearTimeout(timer);
      await client.destroy();
    }
  };
}

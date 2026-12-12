import { BaseTelegramClient, MemoryStorage, WebCryptoProvider, WebPlatform } from "@mtcute/web";

export function createInstantViewClient(apiId, wasmInput, apiHash = "") {
  const platform = new WebPlatform();
  platform.isOnline = () => true;
  platform.onNetworkChanged = () => () => {};
  return new BaseTelegramClient({
    apiId,
    apiHash,
    crypto: new WebCryptoProvider({ wasmInput }),
    platform,
    storage: new MemoryStorage(),
    disableUpdates: true,
    logLevel: 0,
  });
}

export async function fetchInstantViewPage(client, url, abortSignal) {
  const response = await client.call({ _: "messages.getWebPage", url, hash: 0 }, {
    abortSignal,
    timeout: 10_000,
    floodSleepThreshold: 0,
    maxRetryCount: 0,
  });
  const page = response.webpage?.cachedPage;
  return page?._ === "page" && !page.part ? page : null;
}

import assert from "node:assert/strict";
import test from "node:test";
import { clip, FILE_LIMIT, makeJob } from "../src/source.js";
import { readSource, summarize } from "../src/summary.js";
import { handleWebhook } from "../src/webhook.js";
import { instantViewText } from "../src/instant-view-text.js";

test("falls back to readable Instant View content when a public article fails", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  const url = "https://example.org/article";
  const text = "这段正文通过 Telegram 即时预览取得，机器人可以对它进行总结。".repeat(3);
  const result = await readSource({}, { text: url, article: { url, only: true } }, async (value) => {
    assert.equal(value, url);
    return text;
  });
  assert.ok(result.text.startsWith(text));
  assert.match(result.notes.join(""), /Telegram 即时预览/);
});

test("extracts nested Instant View text and rejects a title without a body", () => {
  const plain = (text) => ({ _: "textPlain", text });
  const title = { _: "pageBlockTitle", text: plain("文章标题".repeat(30)) };
  const paragraph = "正文文字保留其中的链接文字。".repeat(7);
  const body = { _: "pageBlockParagraph", text: { _: "textConcat", texts: [
    plain(paragraph), { _: "textUrl", text: plain("链接标签"), url: "https://example.org" },
  ] } };
  assert.equal(instantViewText({ blocks: [title] }), "");
  assert.equal(instantViewText({ blocks: [{ _: "pageBlockDetails", blocks: [body] }] }), paragraph + "链接标签");
});

const config = { BOT_USERNAME: "TestSummaryBot" };
const update = (message) => ({
  update_id: 11,
  message: { message_id: 42, chat: { id: 34, type: "private" }, from: { id: 34 }, ...message },
});
const request = (message, secret = "telegram-webhook-test") => new Request("https://example.test/telegram", {
  method: "POST",
  body: JSON.stringify(update(message)),
  headers: { "X-Telegram-Bot-Api-Secret-Token": secret },
});

test("manual quote takes priority over the full reply and its attachment", () => {
  const job = makeJob(update({
    text: "/summary",
    quote: { text: "指定的文字" },
    reply_to_message: { caption: "整条消息", photo: [{ file_id: "other" }] },
  }), config);
  assert.deepEqual(job.source, { text: "指定的文字", type: "引用片段" });
});

test("video replies retain topic and clearly disclose that only the cover is available", () => {
  const job = makeJob(update({
    text: "/summary@testsUMMARYbot",
    chat: { id: -123, type: "supergroup" },
    is_topic_message: true,
    message_thread_id: 91,
    reply_to_message: {
      caption: "发布视频",
      video: { file_id: "video", thumbnail: { file_id: "thumb" }, cover: [{ file_id: "cover" }] },
    },
  }), config);
  assert.equal(job.threadId, 91);
  assert.equal(job.source.file.id, "cover");
  assert.match(job.source.note, /仅根据封面/);
});

test("recognizes whole text, voice, images and files with captions", () => {
  const answer = (target) => makeJob(update({ text: "/summary", reply_to_message: target }), config).source;
  assert.equal(answer({ text: "原始文字" }).text, "原始文字");
  assert.equal(answer({ voice: { file_id: "voice" } }).file.kind, "audio");
  assert.equal(answer({ photo: [{ file_id: "small" }, { file_id: "large", file_size: FILE_LIMIT + 1 }] }).file.id, "small");
  const document = answer({ caption: "会议", document: { file_name: "minutes.PDF", file_id: "doc" } });
  assert.equal(document.file.mime, "application/pdf");
  assert.equal(document.text, "会议");
});

test("cross-chat references without a body request forwarding", () => {
  const job = makeJob(update({ text: "/summary", external_reply: { origin: { type: "channel" } } }), config);
  assert.match(job.reply, /转发/);
  assert.equal(job.source, undefined);
});

test("a forwarded Source link preserves the original UTF-16 offsets", () => {
  const text = "📝 标题\n\n▎Source";
  const job = makeJob(update({
    text,
    forward_origin: { type: "channel" },
    entities: [{ type: "text_link", offset: text.indexOf("Source"), length: 6, url: "https://example.com/article" }],
    link_preview_options: { url: "https://example.com/unrelated" },
  }), config);
  assert.deepEqual(job.source.article, { url: "https://example.com/article", only: true });
});

test("a selected Source quote keeps its link without using links outside the selection", () => {
  const selected = "标题\n\n▎Source";
  const original = "📝 详情另见说明。\n\n" + selected;
  const job = makeJob(update({
    text: "/summary",
    quote: { text: selected, position: original.indexOf(selected) },
    reply_to_message: {
      text: original,
      entities: [
        { type: "text_link", offset: original.indexOf("说明"), length: 2, url: "https://example.com/other" },
        { type: "text_link", offset: original.indexOf("Source"), length: 6, url: "https://example.com/article" },
      ],
    },
  }), config);
  assert.deepEqual(job.source.article, { url: "https://example.com/article", only: true });
});

test("a bare URL or Source-only title is never treated as an article body", async (t) => {
  const read = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 403 }));
  const text = "标题\n\n▎Source";
  const missing = makeJob(update({ text, forward_origin: { type: "channel" } }), config).source;
  const withoutUrl = await readSource({}, missing);
  assert.equal(withoutUrl.text, "");
  assert.match(withoutUrl.notes.join(), /没有提供/);
  assert.equal(read.mock.callCount(), 0);

  const url = "https://example.com/article";
  const source = makeJob(update({
    text: "/summary",
    reply_to_message: { text: url, entities: [{ type: "url", offset: 0, length: url.length }] },
  }), config).source;
  const blocked = await readSource({}, source);
  assert.equal(blocked.text, "");
  assert.match(blocked.notes.join(), /未能读取/);
  assert.equal(read.mock.callCount(), 1);
});

test("article redirects are revalidated and a returned public body is used", async (t) => {
  const body = "这是网页正文。".repeat(18);
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(request.redirect, "manual");
    switch (url.pathname) {
      case "/redirect":
        return new Response(null, { status: 302, headers: { location: "https://127.0.0.1/private" } });
      case "/public":
        return new Response(null, { status: 302, headers: { location: "/article" } });
      case "/article":
        return new Response(body, { headers: { "content-type": "text/plain; charset=utf-8" } });
      default:
        assert.fail("Unexpected outbound request");
    }
  });
  const refused = await readSource({}, { text: "标题", article: { url: "https://example.com/redirect", only: true } });
  assert.equal(refused.text, "");
  assert.equal(fetchMock.mock.callCount(), 1);
  const accepted = await readSource({}, { text: "标题", article: { url: "https://example.com/public", only: true } });
  assert.ok(accepted.text.startsWith(body));
  assert.match(accepted.notes.join(), /网页内容/);
});

test("summarizes a forwarded command as text and requires an explicit trigger in groups", () => {
  const forwarded = { text: "/help", forward_origin: { type: "channel" } };
  assert.equal(makeJob(update(forwarded), config).source.text, "/help");
  assert.equal(makeJob(update({
    ...forwarded, text: "转发正文", chat: { type: "group", id: -10 },
  }), config), null);
  assert.equal(makeJob(update({ text: "/summary@otherbot" }), config), null);
});

test("allowlists protect summaries while /id remains available for setup", () => {
  const limited = { ...config, ALLOWED_USER_IDS: "36, 37", ALLOWED_CHAT_IDS: "34" };
  assert.match(makeJob(update({ text: "/summary" }), limited).reply, /仅对指定/);
  assert.match(makeJob(update({ text: "/id" }), limited).reply, /34/);
});

test("Webhook rejects forged requests, deduplicates update IDs, and retries enqueue failures", async () => {
  const submitted = [];
  const env = {
    ...config, TG_BOT_TOKEN: "fake", TG_WEBHOOK_SECRET: "telegram-webhook-test",
    SUMMARIES: {
      async createBatch({ instances: [entry] }) {
        if (submitted.some((item) => item.id === entry.id)) return { created: [], errors: [{ code: 10405 }] };
        submitted.push(entry);
        return { created: [{ id: entry.id }], errors: [] };
      },
    },
  };
  const message = { text: "/summary", reply_to_message: { text: "原文" } };
  assert.equal((await handleWebhook(request(message, "different-secret"), env)).status, 403);
  assert.equal(submitted.length, 0);
  assert.equal((await handleWebhook(request(message), env)).status, 204);
  assert.equal((await handleWebhook(request(message), env)).status, 204);
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].id, "telegram-11");
  assert.equal(submitted[0].params.source.text, "原文");
  env.SUMMARIES.createBatch = async () => ({ created: [], errors: [{ code: 19999 }] });
  assert.equal((await handleWebhook(request(message), env)).status, 503);
});

test("file limit preserves captions and reports skipped media", async () => {
  const content = await readSource({}, { text: "保留说明", file: { size: FILE_LIMIT + 1 } });
  assert.equal(content.text, "保留说明");
  assert.match(content.notes.join(), /4 MiB/);
});

test("voice transcription and document conversion feed extracted content into the summary", async (t) => {
  t.mock.method(globalThis, "fetch", async (url) => url.endsWith("/getFile")
    ? Response.json({ ok: true, result: { file_path: "folder/file" } })
    : new Response(new Uint8Array([1, 2, 3])));
  const ai = {
    async run(model, input) {
      if (model.includes("whisper")) {
        assert.equal(input.audio, "AQID");
        return { text: "音频转写" };
      }
      assert.match(input.messages[1].content, /音频转写/);
      return { response: "转写的重点" };
    },
    async toMarkdown([document]) {
      assert.equal(document.blob.type, "application/pdf");
      assert.equal(document.blob.size, 3);
      return [{ format: "text", data: "PDF 内容" }];
    },
  };
  const env = { TG_BOT_TOKEN: "123456:example_test_token", AI: ai };
  const voice = await readSource(env, { file: { id: "voice", kind: "audio" } });
  assert.equal(await summarize(env, "语音", voice.text, voice.notes), "总结\n转写的重点");
  const pdf = await readSource(env, { file: { id: "pdf", kind: "document", name: "file.pdf", mime: "application/pdf" } });
  assert.equal(pdf.text, "PDF 内容");
});

test("DeepSeek is used only when its key is configured", async (t) => {
  const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.deepseek.com/chat/completions");
    assert.equal(init.headers.authorization, "Bearer example-test-key");
    const payload = JSON.parse(init.body);
    assert.equal(payload.model, "deepseek-flash");
    assert.deepEqual(payload.thinking, { type: "disabled" });
    return Response.json({ choices: [{ message: { content: "重点" } }] });
  });
  assert.equal(await summarize({ DEEPSEEK_API_KEY: "example-test-key" }, "文字", "输入文字", []), "总结\n重点");
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("truncation preserves complete emoji", () => {
  assert.equal(clip("甲🧩乙", 3), "甲…");
});

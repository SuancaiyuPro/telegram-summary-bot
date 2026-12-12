import { articleReference } from "./article.js";

const CONVERTIBLE_TYPES = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odt: "application/vnd.oasis.opendocument.text",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
};

export const FILE_LIMIT = 4 * 1024 * 1024;
export const TEXT_LIMIT = 12_000;

export function clip(text, limit) {
  if (text.length <= limit) return text;
  let end = limit - 1;
  if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end--;
  return text.slice(0, end) + "…";
}

function attachment(file, kind, name, mime) {
  return file?.file_id
    ? { id: file.file_id, size: file.file_size, kind, name, mime }
    : null;
}

function photoAttachment(photos) {
  if (!photos?.length) return null;
  const largestWithinLimit = photos.findLast((photo) => !photo.file_size || photo.file_size <= FILE_LIMIT);
  return attachment(largestWithinLimit ?? photos[0], "image", "photo.jpg", "image/jpeg");
}

function documentAttachment(document) {
  const extension = document.file_name?.split(".").at(-1)?.toLowerCase();
  if (["txt", "md", "log", "json", "csv", "tsv"].includes(extension)) {
    return attachment(document, "text", "document." + extension, "text/plain");
  }
  const mime = Object.hasOwn(CONVERTIBLE_TYPES, extension) && CONVERTIBLE_TYPES[extension];
  if (!mime) return null;
  return attachment(document, mime.startsWith("image/") ? "image" : "document", "document." + extension, mime);
}

function pollText(poll) {
  const options = (poll.options ?? []).map((option) =>
    typeof option.voter_count === "number"
      ? `${option.text}（${option.voter_count} 票）`
      : option.text,
  );
  return [poll.question, poll.description, ...options, poll.explanation].filter(Boolean).join("\n");
}

function messageSource(message) {
  const text = message.text?.trim() || message.caption?.trim() || "";
  if (message.poll) return { text: pollText(message.poll), type: "投票" };
  if (message.checklist) {
    const { title, tasks } = message.checklist;
    const items = (tasks ?? []).map((task) => {
      const done = task.completed_by_user || task.completed_by_chat || task.completion_date;
      return `${done ? "已完成" : "待完成"} · ${task.text}`;
    });
    return { text: [title, ...items].filter(Boolean).join("\n"), type: "清单" };
  }
  if (message.photo) return { text, file: photoAttachment(message.photo), type: "图片" };

  const video = message.animation ?? message.video ?? message.video_note ?? message.live_photo;
  if (video) {
    const file = photoAttachment(video.cover ?? video.photo)
      ?? attachment(video.thumbnail, "image", "preview.jpg", "image/jpeg");
    return { text, file, type: "视频", note: file
      ? "视频仅根据封面和可用说明总结。"
      : "Telegram 未提供可分析的视频封面，只能读取说明文字。" };
  }
  if (message.voice || message.audio) {
    const audio = message.voice ?? message.audio;
    const extension = audio.file_name?.split(".").at(-1)?.toLowerCase();
    const name = message.voice ? "voice.ogg" : "audio." + (extension || "mp3");
    return {
      text,
      file: attachment(audio, "audio", name, audio.mime_type),
      type: message.voice ? "语音" : "音频",
    };
  }
  if (message.document) {
    const file = documentAttachment(message.document);
    return { text, file, type: "文件", note: file ? undefined : "此文件格式暂不支持，只有消息附带的文字可用。" };
  }
  if (message.sticker) {
    const { sticker } = message;
    const animated = sticker.is_animated || sticker.is_video;
    const file = animated
      ? attachment(sticker.thumbnail, "image", "preview.jpg", "image/jpeg")
      : attachment(sticker, "image", "sticker.webp", "image/webp");
    return { text: sticker.emoji ?? "", file, type: "贴纸", note: animated ? "动态贴纸仅根据缩略图和附带表情总结。" : undefined };
  }
  return { text, type: "文字" };
}

function idAllowed(list, id) {
  return !list?.trim() || list.split(",").some((entry) => entry.trim() === String(id));
}

function quoteEntities(quote, original) {
  const entities = quote.entities ?? [];
  const originalText = original?.text ?? original?.caption;
  if (!originalText) return entities;

  let start = quote.position;
  if (!Number.isSafeInteger(start) || originalText.slice(start, start + quote.text.length) !== quote.text) {
    start = originalText.indexOf(quote.text);
    if (start < 0 || start !== originalText.lastIndexOf(quote.text)) return entities;
  }

  const originalEntities = original.text == null ? original.caption_entities : original.entities;
  const end = start + quote.text.length;
  return entities.concat((originalEntities ?? [])
    .filter((entity) => (entity.type === "text_link" || entity.type === "url") &&
      entity.offset >= start && entity.offset + entity.length <= end)
    .map((entity) => ({ ...entity, offset: entity.offset - start })));
}

export function makeJob(update, env) {
  const message = update.message;
  if (!message?.chat || message.from?.is_bot || !Number.isSafeInteger(update.update_id)) return null;

  const isPrivate = message.chat.type === "private";
  if (!isPrivate && !["group", "supergroup"].includes(message.chat.type)) return null;
  const forward = isPrivate && Boolean(message.forward_origin);
  const command = forward ? null : /^\/(start|help|summary|id)(?:@([a-z0-9_]+))?(?=\s|$)/i.exec(message.text ?? "");
  if (!forward && !command) return null;
  const username = env.BOT_USERNAME?.toLowerCase().replace(/^@/, "");
  if (command?.[2] && command[2].toLowerCase() !== username) return null;

  const job = {
    chatId: message.chat.id,
    messageId: message.message_id,
    threadId: message.is_topic_message ? message.message_thread_id : undefined,
  };
  if (isPrivate && Number.isSafeInteger(message.from?.id) && message.from.id === message.chat.id) {
    job.privateUserId = message.from.id;
  }
  const name = command?.[1]?.toLowerCase();
  if (name === "id") {
    return { ...job, reply: `你的 Telegram ID：${message.from?.id ?? "未知"}\n当前聊天 ID：${message.chat.id}` };
  }
  if (!idAllowed(env.ALLOWED_USER_IDS, message.from?.id) || !idAllowed(env.ALLOWED_CHAT_IDS, message.chat.id)) {
    return { ...job, reply: "这台机器人仅对指定用户或聊天开放。" };
  }
  if (name === "start" || name === "help") {
    const processing = env.DEEPSEEK_API_KEY ? "摘要由 DeepSeek 生成，附件由 Cloudflare Workers AI 解析" : "提交的内容由 Cloudflare Workers AI 处理";
    return { ...job, reply: `转发一条消息给我，或回复目标消息发送 ${isPrivate ? "/summary" : "/summary@" + username}。选中文字引用时，我读取所选片段。引用或转发文章链接时，我会尝试读取公开网页。${processing}。\n用 /id 查看你的 Telegram ID 和当前聊天 ID。` };
  }

  if (!forward && message.quote?.text?.trim()) {
    const { text } = message.quote;
    const article = articleReference(text, quoteEntities(message.quote, message.reply_to_message));
    const source = { text: text.trim(), type: "引用片段" };
    if (article?.only) source.article = article;
    return { ...job, source };
  }

  const target = forward ? message : message.reply_to_message ?? message.external_reply;
  if (!target) {
    return { ...job, reply: "请回复想总结的消息，或直接转发到机器人私聊。" };
  }
  const source = messageSource(target);
  const article = articleReference(
    target.text ?? target.caption ?? "",
    target.text == null ? target.caption_entities : target.entities,
    target.link_preview_options,
    target.reply_markup,
  );
  if (article) source.article = article;
  if (!source.text && !source.file && !source.article?.url) {
    return { ...job, reply: source.note ?? (message.external_reply
      ? "Telegram 没有提供这条跨聊天引用的正文。请选中正文引用，或把原消息转发给我。"
      : "这条消息没有可读的内容。可以发文字、图片、语音或支持的文档。") };
  }
  if (target.media_group_id) {
    source.note = [source.note, "这次只读取了被选中的相册项目。"].filter(Boolean).join("\n");
  }
  return { ...job, source };
}

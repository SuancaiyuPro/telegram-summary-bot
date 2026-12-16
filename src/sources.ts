import { articleReference, boundedBody, readArticle } from './articles.ts';
import { clip, telegram } from './telegram.ts';
import { reserveWorkersAi } from './workers-ai.ts';
import { botPolicy } from './policy.ts';
import { compactImageInstruction, extractPersonalMedia, imageCompletionText, imageInstruction, isSummaryRetryable, modelMessage, personalMediaCredential } from './models.ts';
import { base64 } from './security.ts';

const mib = 1024 * 1024;
const fileLimitKeys = { text: 'textMb', document: 'documentMb', audio: 'audioMb', image: 'imageMb' } as const;
const fileSwitchKeys = { text: 'textFiles', document: 'documents', audio: 'audio', image: 'images' } as const;
const whisper = '@cf/openai/whisper-large-v3-turbo';
const vision = '@cf/google/gemma-4-26b-a4b-it';
const imageTypes = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const documentTypes = {
  pdf: 'application/pdf', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet'
};
const textTypes = new Set(['txt', 'md', 'log', 'json', 'csv', 'tsv']);

type FileKind = 'text' | 'document' | 'audio' | 'image';
type Attachment = { id: string; kind: FileKind; name: string; mime: string; size?: number; duration?: number };
export type Material = { text: string; type: string; attachment?: Attachment; article?: { url: string | null; only: boolean }; notes: string[] };

function file(ref, kind: FileKind, name: string, mime: string): Attachment | undefined {
  return typeof ref?.file_id === 'string' && ref.file_id ? { id: ref.file_id, kind, name, mime, size: ref.file_size, duration: ref.duration } : undefined;
}

function photos(items, maxImageMb: number) {
  const photo = items?.findLast(item => !item.file_size || item.file_size <= maxImageMb * mib) ?? items?.[0];
  return file(photo, 'image', 'photo.jpg', 'image/jpeg');
}

function document(ref) {
  const mime = ref.mime_type?.split(';')[0]?.trim().toLowerCase();
  const extension = ref.file_name?.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ??
    Object.entries({ ...documentTypes, ...imageTypes }).find(([, type]) => type === mime)?.[0] ??
    ({ 'text/plain': 'txt', 'text/markdown': 'md', 'application/json': 'json', 'text/csv': 'csv', 'text/tab-separated-values': 'tsv' })[mime];
  if (textTypes.has(extension)) return file(ref, 'text', `document.${extension}`, 'text/plain');
  if (Object.hasOwn(imageTypes, extension)) return file(ref, 'image', `image.${extension}`, imageTypes[extension]);
  if (Object.hasOwn(documentTypes, extension)) return file(ref, 'document', `document.${extension}`, documentTypes[extension]);
}

function pollText(poll) {
  const options = (poll.options ?? []).map(option => Number.isSafeInteger(option.voter_count) && option.voter_count >= 0 ?
    `${option.text}（${option.voter_count} 票）` : option.text);
  const count = Number.isSafeInteger(poll.total_voter_count) ? `总投票人数：${poll.total_voter_count}` : '';
  return ['投票：' + poll.question, poll.description, ...options, count, poll.is_closed ? '投票已结束' : '', poll.explanation].filter(Boolean).join('\n');
}

function checklistText(checklist) {
  const items = (checklist.tasks ?? []).map(task => `${task.completed_by_user || task.completed_by_chat || task.completion_date ? '已完成' : '待完成'} · ${task.text}`);
  return ['清单：' + checklist.title, ...items].join('\n');
}

function bodyOf(message, maxImageMb: number): Material {
  const raw = String(message.text ?? message.caption ?? '');
  const article = articleReference(raw, message.text == null ? message.caption_entities : message.entities, message.link_preview_options, message.reply_markup) ?? undefined;
  const base = { text: raw.trim(), type: '文字', article, notes: [] };
  if (message.poll) return { ...base, text: pollText(message.poll), type: '投票' };
  if (message.checklist) return { ...base, text: checklistText(message.checklist), type: '清单' };
  if (message.photo?.length) return { ...base, attachment: photos(message.photo, maxImageMb), type: '图片' };
  const video = message.animation ?? message.video ?? message.video_note ?? message.live_photo;
  if (video) {
    const cover = photos(video.cover ?? video.photo, maxImageMb) ?? file(video.thumbnail, 'image', 'preview.jpg', 'image/jpeg');
    return { ...base, article: undefined, attachment: cover, type: '视频预览', notes: [cover ? '视频仅根据封面或缩略图及附言总结。' : 'Telegram 未提供视频封面或缩略图。'] };
  }
  const audio = message.voice ?? message.audio;
  if (audio) {
    const mime = typeof audio.mime_type === 'string' ? audio.mime_type.split(';')[0].toLowerCase() : '';
    const extension = /\.(flac|mp3|mp4|m4a|mpeg|mpga|ogg|wav|webm)$/i.exec(audio.file_name ?? '')?.[1]?.toLowerCase() ??
      ({ 'audio/ogg': 'ogg', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/flac': 'flac', 'audio/wav': 'wav', 'audio/webm': 'webm' })[mime] ??
      (message.voice ? 'ogg' : 'mp3');
    const safeMime = /^[a-z0-9-]+\/[a-z0-9.+-]+$/.test(mime) ? mime : message.voice ? 'audio/ogg' : 'audio/mpeg';
    return { ...base, attachment: file(audio, 'audio', `audio.${extension}`, safeMime), type: message.voice ? '语音' : '音频' };
  }
  if (message.document) {
    const attachment = document(message.document);
    return { ...base, attachment, type: '文件', notes: attachment ? [] : ['暂时无法读取这个文件格式。'] };
  }
  if (message.sticker) {
    const sticker = message.sticker;
    const animated = sticker.is_animated || sticker.is_video;
    const attachment = animated ? file(sticker.thumbnail, 'image', 'preview.jpg', 'image/jpeg') : file(sticker, 'image', 'sticker.webp', 'image/webp');
    const notes = animated ? [attachment ? '动态贴纸仅根据缩略图及附带表情总结。' : 'Telegram 未提供动态贴纸缩略图。'] : [];
    return { ...base, article: undefined, text: [base.text, sticker.emoji].filter(Boolean).join('\n'), attachment, type: '贴纸', notes };
  }
  return base;
}

function selectedEntities(quote, original) {
  const entities = quote.entities ?? [];
  const text = original?.text ?? original?.caption;
  if (typeof text !== 'string') return entities;
  let start = quote.position;
  if (!Number.isInteger(start) || start < 0 || text.slice(start, start + quote.text.length) !== quote.text) {
    start = text.indexOf(quote.text);
    if (start === -1 || start !== text.lastIndexOf(quote.text)) return entities;
  }
  const end = start + quote.text.length;
  const originalEntities = original.text == null ? original.caption_entities : original.entities;
  return entities.concat((originalEntities ?? []).filter(entity => ['text_link', 'url'].includes(entity.type) &&
    entity.offset >= start && entity.offset + entity.length <= end).map(entity => ({ ...entity, offset: entity.offset - start })));
}

export function summarySource(message, direct = false, maxImageMb = 4): Material | null {
  if (direct) return bodyOf(message, maxImageMb);
  const target = message.reply_to_message ?? message.external_reply;
  const quote = message.quote ?? message.external_reply?.quote;
  if (typeof quote?.text === 'string' && quote.text.trim()) {
    const article = articleReference(quote.text, selectedEntities(quote, message.reply_to_message));
    const notes = target && bodyOf(target, maxImageMb).attachment ? ['当前选择了附言片段。要解析附件，请回复整条原消息后发送 /sum。'] : [];
    return { text: quote.text.trim(), type: '引用片段', article: article ?? undefined, notes };
  }
  if (!target) return null;
  const source = bodyOf(target, maxImageMb);
  if (target.media_group_id) source.notes.push('本次只读取了选中的相册项目。');
  return source;
}

class SourceError extends Error {}

async function download(env, attachment: Attachment) {
  const limit = botPolicy(env)[fileLimitKeys[attachment.kind]] * mib;
  const limitError = new SourceError(`附件超过 ${limit / mib} MiB 上限。`);
  if (attachment.size > limit) throw limitError;
  const metadata = await telegram(env, 'getFile', { file_id: attachment.id });
  if (metadata.file_size > limit) throw limitError;
  const parts = metadata.file_path?.split('/');
  if (!parts?.length || parts.some(part => !/^[a-z0-9_.-]+$/i.test(part) || part === '.' || part === '..')) throw new Error('invalid_file_path');
  const response = await fetch(`https://api.telegram.org/file/bot${env.BOT_TOKEN}/${parts.map(encodeURIComponent).join('/')}`,
    { signal: AbortSignal.timeout(20000), redirect: 'error', cache: 'no-store' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('telegram_download_failed');
  }
  return boundedBody(response, limit, limitError);
}

function decodeText(bytes: ArrayBuffer, textLimit: number) {
  const array = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, textLimit * 4 + 8));
  const stream = array.byteLength < bytes.byteLength;
  if (array[0] === 0xff && array[1] === 0xfe) return new TextDecoder('utf-16le', { fatal: true }).decode(array, { stream });
  if (array[0] === 0xfe && array[1] === 0xff) return new TextDecoder('utf-16be', { fatal: true }).decode(array, { stream });
  for (const encoding of ['utf-8', 'gb18030']) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(array, { stream }); } catch {}
  }
  throw new SourceError('文件文本编码无法识别。');
}

async function attachmentText(env, attachment: Attachment, sharedMediaBlock: string | null, chat?: string, personal = null) {
  const policy = botPolicy(env);
  if (!policy[fileSwitchKeys[attachment.kind]]) throw new SourceError('管理员已暂停这个类型的附件解析。');
  if (!personal && attachment.kind !== 'text' && sharedMediaBlock) throw new SourceError(`共享内容解析已跳过。${sharedMediaBlock}如有附言，仍可总结附言。`);
  if (attachment.kind === 'audio' && (!Number.isFinite(attachment.duration) || attachment.duration < 0 || attachment.duration > policy.audioMinutes * 60)) {
    throw new SourceError(`语音或音频须有可用时长，最长支持 ${policy.audioMinutes} 分钟。`);
  }
  const bytes = await download(env, attachment);
  if (personal) return extractPersonalMedia(env, personal, attachment.kind === 'audio'
    ? { kind: 'audio', bytes, mime: attachment.mime, name: attachment.name }
    : { kind: 'image', bytes, mime: attachment.mime });
  if (attachment.kind === 'text') return decodeText(bytes, policy.maxInput);
  if (attachment.kind === 'document') {
    if (typeof env.AI?.toMarkdown !== 'function') throw new Error('document_converter_unavailable');
    const [result] = await env.AI.toMarkdown([{ name: attachment.name, blob: new Blob([bytes], { type: attachment.mime }) }]);
    return result?.format === 'error' ? '' : result?.data;
  }
  if (attachment.kind === 'audio') {
    const neurons = Math.max(1, Math.ceil((attachment.duration + 1) * 46.63 / 60));
    if (!await reserveWorkersAi(env, neurons, chat)) throw new SourceError('内容解析的免费额度暂不可用。');
    const result = await env.AI.run(whisper, { audio: base64(bytes), task: 'transcribe' });
    return result?.text;
  }
  const dataUrl = `data:${attachment.mime};base64,${base64(bytes)}`;
  for (const [attempt, instruction] of [imageInstruction, compactImageInstruction].entries()) {
    if (!await reserveWorkersAi(env, 200, chat)) {
      if (attempt) break;
      throw new SourceError('内容解析的免费额度暂不可用。');
    }
    const result = await env.AI.run(vision, { stream: false, max_completion_tokens: attempt ? 2000 : 1000, temperature: 0.1,
      chat_template_kwargs: { enable_thinking: false },
      messages: [
        { role: 'system', content: instruction },
        { role: 'user', content: [{ type: 'image_url', image_url: { url: dataUrl } }, { type: 'text', text: '读取这张图片。' }] }
      ]
    });
    const output = imageCompletionText(result) || (typeof result?.response === 'string' ? result.response.trim() : '');
    if (output) return output;
    if (result?.choices?.[0]?.finish_reason !== 'length') {
      throw new SourceError('图片模型没有返回可读内容。请发送清晰原图，或将长截图按章节拆开。');
    }
  }
  throw new SourceError('图片模型达到输出上限。请把长截图按表格或章节分成几张再发送。');
}

export async function readMaterial(env, source: Material, sharedMediaBlock: string | null, chat?: string, personalOwner?: string) {
  const policy = botPolicy(env);
  const notes = [...source.notes];
  const parts = [];
  let retryable = false;
  let personalCredential: string | undefined;
  if (source.text && !source.article?.only) parts.push(source.text);
  if (source.article) {
    let article = '';
    if (source.article.url && policy.web) {
      try { article = await readArticle(source.article.url, policy.webKb * 1024); }
      catch (error) { retryable = isSummaryRetryable(error); }
    }
    if (article.trim()) parts.push(`网页正文：\n${article.trim()}`);
    else notes.push(!policy.web ? '管理员已暂停读取网页。' : source.article.url ? '无法读取网页正文。' : '未找到可读取的公开 HTTPS 原文地址。');
  }
  if (source.attachment) {
    const kind = source.attachment.kind;
    const personal = personalOwner && (kind === 'audio' || kind === 'image') && policy[fileSwitchKeys[kind]]
      ? await personalMediaCredential(env, personalOwner, kind) : null;
    personalCredential = personal?.row.id;
    try {
      const extracted = await attachmentText(env, source.attachment, sharedMediaBlock, chat, personal);
      if (typeof extracted === 'string' && extracted.trim()) parts.push(extracted.trim());
      else notes.push('附件中未提取到可读内容。');
    } catch (error) {
      retryable ||= isSummaryRetryable(error);
      notes.push(error instanceof SourceError ? error.message : personal ? `自有 API 解析附件失败。${modelMessage(error)}` : '附件暂时无法读取或解析。');
    }
  }
  const combined = parts.join('\n\n');
  const text = clip(combined, policy.maxInput);
  if (combined.length > text.length) notes.push(`资料较长，本次仅总结前 ${policy.maxInput} 个字符。`);
  return { text, notes, retryable, personalCredential };
}

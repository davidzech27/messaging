import type { Attachment, AttachmentKind, Delivery, LinkPreview, Message, Reaction, Reactor } from '@bxs/contract';
import { reactionBase, sameReaction } from '@bxs/contract';
import type { BAttachment, BChat, BMessage } from '../beeper/port.ts';
import { type OpRow, type Ops, payloadOf } from '../outbox/ops.ts';
import type { MessageRow, Store, Unit } from '../store.ts';
import { parseJson, singleLine, webDomain } from '../util.ts';
import { sendTarget } from './chat.ts';
import { isPlain, parseRich, plainOf, plainText } from './rich.ts';

const MEDIA_TYPES = new Set(['IMAGE', 'VIDEO', 'VOICE', 'AUDIO', 'FILE', 'STICKER']);
/** Synthetic participant for reactions that exist only as an overlay. */
const ME = '\u0000me';

export type MessageBody = Omit<Message, 'rev'>;

export function attachmentKind(a: BAttachment): AttachmentKind {
  if (a.type === 'img') return 'image';
  if (a.type === 'video') return 'video';
  if (a.type === 'audio') return 'audio';
  return 'file';
}

export function attachmentUrl(listId: string, messageId: string, index: number): string {
  return `/api/chats/${encodeURIComponent(listId)}/messages/${encodeURIComponent(messageId)}/attachments/${index}`;
}

export function participantAvatarUrl(listId: string, participantId: string): string {
  return `/api/chats/${encodeURIComponent(listId)}/participants/${encodeURIComponent(participantId)}/avatar`;
}

export function reactionImageUrl(listId: string, messageId: string, key: string): string {
  return `/api/chats/${encodeURIComponent(listId)}/messages/${encodeURIComponent(messageId)}/reactions/${encodeURIComponent(key)}`;
}

export function emojiImageUrl(listId: string, messageId: string, index: number): string {
  return `/api/chats/${encodeURIComponent(listId)}/messages/${encodeURIComponent(messageId)}/emoji/${index}`;
}

export function linkImageUrl(listId: string, messageId: string, index: number): string {
  return `/api/chats/${encodeURIComponent(listId)}/messages/${encodeURIComponent(messageId)}/links/${index}`;
}

const MAX_LINKS = 4;

/** Only web links, and the index in the url is the index in Beeper's own list, so the image can be found again. */
function linksOf(raw: BMessage | null, listId: string, messageId: string): LinkPreview[] {
  const out: LinkPreview[] = [];
  for (const [i, link] of (raw?.links ?? []).entries()) {
    const domain = webDomain(link?.url);
    if (!domain || out.length >= MAX_LINKS) continue;
    out.push({
      url: link.url as string,
      title: singleLine(plainText(link.title) || domain, 200),
      summary: link.summary ? singleLine(plainText(link.summary), 300) || null : null,
      domain: webDomain(link.originalURL) ?? domain,
      image: link.img ? linkImageUrl(listId, messageId, i) : null,
    });
  }
  return out;
}

function isSeen(seen: BMessage['seen']): boolean {
  if (seen === true) return true;
  if (typeof seen === 'string') return seen !== '';
  if (seen && typeof seen === 'object') return Object.values(seen).some((v) => v === true || (typeof v === 'string' && v !== ''));
  return false;
}

function deliveryOf(status: string | undefined): Delivery {
  if (status === 'PENDING') return 'sending';
  if (status === 'FAIL_RETRIABLE' || status === 'FAIL_PERMANENT') return 'failed';
  return 'sent';
}

/** `personOf` describes a participant (null: the user; returns null for someone not known); `imageOf` gives the url core serves a key's picture at. */
function reactionsOf(
  raw: BMessage | null,
  isSelf: (id: string) => boolean,
  overlays: OpRow[],
  personOf: (id: string | null) => Reactor | null,
  imageOf: (key: string) => string,
): Reaction[] {
  // One reaction however its key is written (see reactionBase): shown under the key first seen, with its participants in first-seen order.
  const byKey = new Map<string, { key: string; who: Set<string>; pictured: boolean }>();
  const group = (key: string) => {
    const base = reactionBase(key);
    let held = byKey.get(base);
    if (!held) byKey.set(base, (held = { key, who: new Set(), pictured: false }));
    return held;
  };
  for (const r of raw?.reactions ?? []) {
    if (typeof r?.reactionKey !== 'string') continue;
    const held = group(r.reactionKey);
    held.who.add(isSelf(r.participantID) ? ME : String(r.participantID));
    if (typeof r.imgURL === 'string' && r.imgURL !== '' && r.reactionKey === held.key) held.pictured = true;
  }
  for (const op of overlays) {
    if (op.kind !== 'react') continue;
    const { key, add } = payloadOf(op, 'react');
    if (add) group(key).who.add(ME);
    else byKey.get(reactionBase(key))?.who.delete(ME);
  }
  const out: Reaction[] = [];
  for (const { key, who, pictured } of byKey.values()) {
    if (who.size === 0) continue;
    const by = [...who].map((id) => personOf(id === ME ? null : id)).filter((person): person is Reactor => person !== null);
    out.push({ key, count: who.size, mine: who.has(ME), by, image: pictured ? imageOf(key) : null });
  }
  return out;
}

/** True when the mirror already shows what a completed op did, so its overlay can go. */
function shown(op: OpRow, raw: BMessage | null, isSelf: (id: string) => boolean): boolean {
  if (!raw) return false;
  switch (op.kind) {
    case 'edit':
      return plainText(raw.text).trim() === payloadOf(op, 'edit').text.trim();
    case 'delete':
      return raw.isDeleted === true;
    case 'react': {
      const { key, add } = payloadOf(op, 'react');
      const has = (raw.reactions ?? []).some((r) => typeof r.reactionKey === 'string' && sameReaction(r.reactionKey, key) && isSelf(r.participantID));
      return has === add;
    }
    default:
      return false;
  }
}

export interface MessageContext {
  store: Store;
  ops: Ops;
  isSelf(id: string): boolean;
}

/** Mirror row + overlays -> the contract Message (without rev). null = not shown to the UI at all. */
export function projectMessage(ctx: MessageContext, unit: Unit, row: MessageRow): MessageBody | null {
  if (row.hidden) return null;
  const { store, ops } = ctx;
  const raw = parseJson<BMessage>(row.raw);
  const listId = store.listId(row.chat_id);
  // An unsent message in a merged chat is labelled with the network it will be routed to.
  const sourceChatId = row.route_chat_id ?? (row.is_local ? sendTarget(store, listId) : row.chat_id);

  const overlays: OpRow[] = [];
  for (const op of ops.messageOverlays(row.chat_id, row.id)) {
    if (op.state === 'done' && shown(op, raw, ctx.isSelf)) ops.retire(unit, op);
    else overlays.push(op);
  }

  const isMe = row.is_me === 1;
  // What Beeper holds is an HTML fragment; what was typed here and has not come back yet is plain text.
  const parsed = raw?.text ? parseRich(raw.text, (index) => emojiImageUrl(listId, row.id, index)).blocks : null;
  const mirrored = raw ? (parsed ? plainOf(parsed) : '') : (row.text ?? '');
  let text = mirrored;
  let edited = Boolean(raw?.editedTimestamp);
  let deleted = raw?.isDeleted === true;
  for (const op of overlays) {
    if (op.kind === 'edit') {
      text = payloadOf(op, 'edit').text;
      edited = true;
    } else if (op.kind === 'delete') deleted = true;
  }

  const attachments: Attachment[] = deleted
    ? []
    : (raw?.attachments ?? []).map((a, i) => ({
        kind: attachmentKind(a),
        name: a.fileName ?? null,
        mime: a.mimeType ?? null,
        bytes: typeof a.fileSize === 'number' ? a.fileSize : null,
        width: a.size?.width ?? null,
        height: a.size?.height ?? null,
        url: a.srcURL || a.id ? attachmentUrl(listId, row.id, i) : null,
      }));

  let delivery: Delivery | null;
  let error: string | null = null;
  if (row.is_local) {
    delivery = (row.delivery as Delivery | null) ?? 'sent';
    if (delivery === 'failed') error = row.error ?? 'not sent';
  } else if (isMe) {
    delivery = deliveryOf(raw?.sendStatus?.status);
    if (delivery === 'failed') error = raw?.sendStatus?.message ?? 'not delivered';
  } else delivery = null;

  const reply = replyOf(ctx, row, raw, listId);
  const merged = store.members(listId).length > 0;
  const sourceChat = merged ? parseJson<BChat>(store.chat(sourceChatId)?.raw) : null;

  return {
    id: row.id,
    chatId: listId,
    sortKey: row.sort_key,
    ts: row.ts,
    sender: {
      id: raw?.senderID ?? (isMe ? 'me' : ''),
      name: raw?.senderName || (isMe ? 'You' : senderName(store, row.chat_id, raw?.senderID)),
      isMe,
    },
    text: deleted ? '' : text,
    // Formatting belongs to the wording Beeper holds: an edit laid over it is plain until it comes back.
    rich: !deleted && parsed && text === mirrored && !isPlain(parsed) ? parsed : null,
    kind: raw?.type === 'NOTICE' ? 'notice' : attachments.length > 0 || MEDIA_TYPES.has(raw?.type ?? '') ? 'media' : 'text',
    attachments,
    links: deleted ? [] : linksOf(raw, listId, row.id),
    replyToId: reply.id,
    replyToText: reply.text,
    reactions: deleted
      ? []
      : reactionsOf(
          raw,
          ctx.isSelf,
          overlays,
          reactor(ctx, row.chat_id, listId),
          (key) => reactionImageUrl(listId, row.id, key),
        ),
    edited: edited && !deleted,
    history: edited && !deleted ? historyOf(row, mirrored, text) : [],
    deleted,
    delivery,
    error,
    sendAt: delivery === 'queued' ? row.send_at : null,
    seen: isMe && isSeen(raw?.seen),
    localOnly: row.local_only === 1 || overlays.some((op) => op.state === 'local'),
    network: merged ? (sourceChat?.network ?? null) : null,
  };
}

/** Who a reaction is from, as the chat knows its people: name and picture. null id: the user. */
function reactor(ctx: MessageContext, chatId: string, listId: string): (id: string | null) => Reactor | null {
  let people: NonNullable<NonNullable<BChat['participants']>['items']> | null = null;
  return (id) => {
    people ??= parseJson<BChat>(ctx.store.chat(chatId)?.raw)?.participants?.items ?? [];
    const person = id === null ? people.find((p) => p.isSelf === true || ctx.isSelf(p.id)) : people.find((p) => p.id === id);
    const name = person?.fullName || person?.username || '';
    const avatar = person?.imgURL ? participantAvatarUrl(listId, person.id) : null;
    if (id === null) return { name: name || 'You', avatar, isMe: true };
    return name === '' ? null : { name, avatar, isMe: false };
  };
}

function senderName(store: Store, chatId: string, senderId: string | undefined): string {
  if (!senderId) return '';
  const chat = parseJson<BChat>(store.chat(chatId)?.raw);
  const user = chat?.participants?.items?.find((p) => p.id === senderId);
  return user?.fullName || user?.username || senderId;
}

function replyOf(ctx: MessageContext, row: MessageRow, raw: BMessage | null, listId: string): { id: string | null; text: string | null } {
  const targetId = raw?.linkedMessageID ?? row.reply_to;
  if (!targetId) return { id: null, text: null };
  const { store } = ctx;
  // The target may be one of our own sends, known to the UI under its local id.
  const localId = targetId.startsWith('local:') ? targetId : store.binding(targetId, row.chat_id);
  const target = localId ? store.localMessage(localId) : store.threadMessage(listId, targetId);
  if (!target) return { id: targetId, text: null };
  const body = parseJson<MessageBody>(target.proj);
  if (!body || body.deleted) return { id: target.id, text: null };
  const quote = body.text ? singleLine(body.text, 140) : (body.attachments[0]?.kind ?? null);
  return { id: target.id, text: quote };
}

/**
 * What the message said before, oldest first: the wordings ingest put on record,
 * and, while an edit made here is still laid over the mirror, the mirror's own.
 */
function historyOf(row: MessageRow, mirrored: string, text: string): string[] {
  const versions = (parseJson<string[]>(row.versions) ?? []).map((was) => plainText(was));
  const pending = mirrored !== text && mirrored !== '' && versions[versions.length - 1] !== mirrored;
  return pending ? [...versions, mirrored] : versions;
}

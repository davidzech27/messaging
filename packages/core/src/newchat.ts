import { localMessageId, type NewChatResponse } from '@bxs/contract';
import { type BChat, type BeeperPort, toBeeperError } from './beeper/port.ts';
import type { Gate } from './gate.ts';
import type { Messages } from './messages.ts';
import type { Projector } from './project/index.ts';
import type { Store } from './store.ts';
import type { Ingest } from './sync/ingest.ts';
import { ApiError, bad, notFound, parseJson } from './util.ts';

/** Someone to start a chat with, as Beeper knows them. */
interface Member {
  account: string;
  id: string;
}

/**
 * A new chat, made with its first message. The one write that cannot be kept
 * local: there is no chat in Beeper to shadow, so it is made in live mode or
 * not at all. The message then goes the way every message goes (the outbox),
 * so it can be unsent while it waits like any other.
 */
export class NewChats {
  constructor(
    private readonly port: BeeperPort,
    private readonly store: Store,
    private readonly gate: Gate,
    private readonly ingest: Ingest,
    private readonly messages: Messages,
    private readonly projector: Projector,
  ) {}

  /** Who the one-to-one chat `chatId` is with, and on which account. */
  private memberOf(chatId: string): Member {
    const row = this.store.listedChat(chatId);
    if (!row) throw notFound('chat');
    const raw = parseJson<BChat>(row.raw);
    const others = (raw?.participants?.items ?? []).filter((u) => typeof u?.id === 'string' && u.isSelf !== true);
    if (!raw || raw.type === 'group' || typeof raw.accountID !== 'string' || others.length !== 1) {
      throw new ApiError('unsupported', 'only a one-to-one chat stands for a person');
    }
    return { account: raw.accountID, id: others[0]!.id };
  }

  private members(list: unknown): Member[] {
    if (!Array.isArray(list) || list.length === 0) throw bad('with must name one person or more');
    const out = list.map((m: unknown): Member => {
      const o = (m ?? {}) as { chatId?: unknown; account?: unknown; id?: unknown };
      if (typeof o.chatId === 'string') return this.memberOf(o.chatId);
      if (typeof o.account === 'string' && typeof o.id === 'string') return { account: o.account, id: o.id };
      throw bad('each of with is {chatId} or {account, id}');
    });
    if (new Set(out.map((m) => m.id)).size !== out.length) throw bad('nobody is in a chat twice');
    if (out.some((m) => m.account !== out[0]!.account)) throw new ApiError('unsupported', 'everyone in a chat is on one account');
    return out;
  }

  async make(body: unknown): Promise<NewChatResponse & { created: boolean }> {
    const req = (body ?? {}) as { clientId?: unknown; with?: unknown; text?: unknown };
    // Asked again with the same clientId: the chat that was made, and its message. Nothing new.
    const again = typeof req.clientId === 'string' ? this.store.localMessage(localMessageId(req.clientId)) : null;
    if (again) {
      const row = this.store.listedChat(again.chat_id);
      if (!row) throw notFound('chat');
      const { message } = this.messages.send(row, req as never);
      return { chat: this.projector.chatWithParticipants(row), message, created: false };
    }
    if (typeof req.text !== 'string' || req.text.trim() === '') throw bad('text must not be empty');
    if (typeof req.clientId !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(req.clientId)) throw bad('clientId must be 8-64 characters of [A-Za-z0-9_-]');
    const members = this.members(req.with);
    if (!this.gate.isOpen()) throw new ApiError('conflict', 'a new chat is made in live mode only: there is nothing to try it on in a dry run');
    // Live kept to a list of chats (BXS_LIVE_CHATS): a chat that does not exist yet is on no list. The guarded fetch refuses it too.
    if ((this.gate as { liveChats?: unknown }).liveChats) throw new ApiError('conflict', 'a new chat is not made while live is kept to a list of chats');
    let made: BChat;
    try {
      made = await this.port.createChat(members[0]!.account, members.map((m) => m.id));
    } catch (err) {
      const e = toBeeperError(err);
      if (e.kind === 'gate') throw new ApiError('conflict', 'a new chat is made in live mode only, and not while live is kept to a list of chats');
      throw new ApiError('internal', `Beeper did not make the chat: ${e.message}`);
    }
    this.store.write((unit) => this.ingest.chats(unit, [made], false));
    const row = this.store.listedChat(made.id);
    if (!row) throw new ApiError('internal', 'Beeper made the chat, but it could not be read back');
    const { message } = this.messages.send(row, { clientId: req.clientId, text: req.text });
    return { chat: this.projector.chatWithParticipants(this.store.listedChat(made.id) ?? row), message, created: true };
  }
}

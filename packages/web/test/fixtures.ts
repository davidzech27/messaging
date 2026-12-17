import type { Chat, Message, Status } from '@bxs/contract';

export function chat(over: Partial<Chat> = {}): Chat {
  return {
    id: 'c1',
    rev: 1,
    title: 'Mara',
    kind: 'dm',
    network: 'WhatsApp',
    avatar: null,
    faces: [],
    handle: null,
    identity: [],
    primary: false,
    notes: '',
    labels: [],
    view: 'inbox',
    lastActivity: 1000,
    preview: null,
    unreadCount: 0,
    unread: false,
    archived: false,
    pinned: false,
    muted: false,
    lowPriority: false,
    draft: null,
    can: { send: true, reply: true, react: true, edit: true, delete: true, deleteWithin: null },
    participantCount: 2,
    participants: null,
    localOnly: false,
    ...over,
  };
}

export function message(over: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    chatId: 'c1',
    rev: 1,
    sortKey: '0001',
    ts: 1000,
    sender: { id: 'u1', name: 'Mara', isMe: false },
    text: 'hi',
    rich: null,
    kind: 'text',
    attachments: [],
    links: [],
    replyToId: null,
    replyToText: null,
    reactions: [],
    edited: false,
    history: [],
    deleted: false,
    delivery: null,
    error: null,
    sendAt: null,
    seen: false,
    localOnly: false,
    network: null,
    ...over,
  };
}

export function status(over: Partial<Status> = {}): Status {
  return {
    contract: 1,
    mode: 'live',
    modeLocked: false,
    liveChats: null,
    beeper: { state: 'connected', live: true, version: null, error: null },
    sync: { state: 'idle', lastReconcileAt: null },
    pending: { queued: 0, failed: 0 },
    dryRun: { messages: 0, changes: 0 },
    settings: { undoSendMs: 0 },
    seq: 10,
    epoch: 'e1',
    ...over,
  };
}

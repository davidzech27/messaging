import { routes } from '@bxs/contract';
import type {
  Chat,
  ChatPatch,
  ChatsPage,
  ErrorBody,
  ErrorCode,
  Message,
  MessagesPage,
  Mode,
  SearchResponse,
  SendMessageRequest,
  Status,
  View, LabelsResponse, PersonResponse, IconsResponse, ContactsResponse, NewChatRequest, NewChatResponse } from '@bxs/contract';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** 'unreachable' = no HTTP answer at all. */
    readonly code: ErrorCode | 'unreachable',
    message: string,
  ) {
    super(message);
  }
}

type Method = 'GET' | 'PUT' | 'PATCH' | 'POST' | 'DELETE';

async function request<T>(method: Method, url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const init: RequestInit = { method, signal };
  if (method !== 'GET') init.headers = { 'Content-Type': 'application/json' };
  if (method !== 'GET' && method !== 'DELETE') init.body = JSON.stringify(body ?? {});
  let res: Response;
  try {
    res = await fetch(url, init);
  } catch {
    // Also where an aborted request ends up; its caller has stopped listening.
    throw new ApiError(0, 'unreachable', 'core unreachable');
  }
  if (res.status === 204) return null as T;
  const json = (await res.json().catch(() => null)) as unknown;
  if (!res.ok) {
    const error = (json as Partial<ErrorBody> | null)?.error;
    throw new ApiError(res.status, error?.code ?? 'internal', error?.message ?? `HTTP ${res.status}`);
  }
  return json as T;
}

export const api = {
  status: () => request<Status>('GET', routes.status()),
  setMode: (mode: Mode) => request<Status>('PUT', routes.mode(), { mode }),
  dryRunReset: () => request<Status>('POST', routes.dryRunReset()),

  chats: (view: View, cursor: string | null) => request<ChatsPage>('GET', routes.chats({ view, cursor })),
  chat: (chatId: string) => request<Chat>('GET', routes.chat(chatId)),
  patchChat: (chatId: string, patch: ChatPatch) => request<Chat>('PATCH', routes.chat(chatId), patch),
  /** A new chat, made with its first message: one person is a chat with them, more are a group. */
  newChat: (req: NewChatRequest) => request<NewChatResponse>('POST', routes.newChat(), req),
  contacts: (q: string, signal?: AbortSignal) => request<ContactsResponse>('GET', routes.contacts(q), undefined, signal),
  openInBeeper: (chatId: string) => request<{ ok: true }>('POST', routes.openInBeeper(chatId)),

  messages: (chatId: string, before: string | null, signal?: AbortSignal) =>
    request<MessagesPage>('GET', routes.messages(chatId, { before }), undefined, signal),
  send: (chatId: string, req: SendMessageRequest) => request<Message>('POST', routes.messages(chatId), req),
  edit: (chatId: string, messageId: string, text: string) =>
    request<Message>('PATCH', routes.message(chatId, messageId), { text }),
  /** null = the message was cancelled before it left (204). */
  remove: (chatId: string, messageId: string) =>
    request<Message | null>('DELETE', routes.message(chatId, messageId)),
  retry: (chatId: string, messageId: string) => request<Message>('POST', routes.retry(chatId, messageId)),
  react: (chatId: string, messageId: string, key: string) =>
    request<Message>('PUT', routes.reaction(chatId, messageId, key)),
  unreact: (chatId: string, messageId: string, key: string) =>
    request<Message>('DELETE', routes.reaction(chatId, messageId, key)),

  /** Over every chat, or with `chatId` within that one (then up to 50 messages and no chats). */
  labels: () => request<LabelsResponse>('GET', routes.labels()),
  icons: () => request<IconsResponse>('GET', routes.icons()),
  person: (chatId: string) => request<PersonResponse>('GET', routes.person(chatId)),
  search: (q: string, chatId?: string) => request<SearchResponse>('GET', routes.search(q, chatId ? 50 : undefined, chatId)),
};

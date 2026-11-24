/** The fake Beeper's control API (docs/FAKE_BEEPER.md), plus a few questions tests keep asking of it. */
import type { Call, Config, InboundRequest, SeedName, StateDump } from '@bxs/fake-beeper';

export type BeeperChat = StateDump['chats'][number];
export type BeeperMessage = StateDump['messages'][number];

export class FakeControl {
  constructor(
    readonly url: string,
    readonly token: string,
  ) {}

  private async req<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.url}/__control${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
    });
    if (!res.ok) throw new Error(`fake control ${method} ${path} → ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** Every Beeper-surface request the fake has received, oldest first. */
  calls = async (): Promise<Call[]> => (await this.req<{ calls: Call[] }>('GET', '/calls')).calls;
  /** Only the writes. Dry-run tests assert this is empty. */
  mutating = async (): Promise<Call[]> => (await this.req<{ calls: Call[] }>('GET', '/calls?mutating=1')).calls;
  clearCalls = () => this.req<object>('POST', '/calls/clear', {});
  reset = (seed?: SeedName) => this.req<object>('POST', '/reset', seed ? { seed } : {});
  /** Someone else sends a message. */
  inbound = (body: InboundRequest) => this.req<BeeperMessage>('POST', '/inbound', body);
  config = (patch: Partial<Config>) => this.req<Config>('POST', '/config', patch);
  state = () => this.req<StateDump>('GET', '/state');
  disconnectSockets = () => this.req<object>('POST', '/ws/disconnect', {});

  /** `POST /v1/chats/{id}/messages` calls: the sends that reached Beeper. */
  async sendCalls(): Promise<Call[]> {
    return (await this.mutating()).filter((c) => c.method === 'POST' && /^\/v1\/chats\/[^/]+\/messages$/.test(c.path));
  }

  /** Mutating calls as short strings, e.g. 'POST /v1/chats/!x:fake/archive'. */
  async writes(): Promise<string[]> {
    return (await this.mutating()).map((c) => `${c.method} ${c.path}`);
  }

  /** Beeper's own view of one chat. */
  async chat(chatID: string): Promise<BeeperChat> {
    const chat = (await this.state()).chats.find((c) => c.id === chatID);
    if (!chat) throw new Error(`fake has no chat ${chatID}`);
    return chat;
  }

  /** Messages Beeper holds for a chat, oldest first, as the network sees them (confirmed only). */
  async messages(chatID: string): Promise<BeeperMessage[]> {
    return (await this.state()).messages.filter((m) => m.chatID === chatID && (!m.sendStatus || m.sendStatus.status === 'SUCCESS'));
  }

  /** Confirmed messages anywhere with exactly this text. */
  async delivered(text: string): Promise<BeeperMessage[]> {
    return (await this.state()).messages.filter((m) => m.text === text && (!m.sendStatus || m.sendStatus.status === 'SUCCESS'));
  }
}

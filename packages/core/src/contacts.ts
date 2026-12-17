import type { Contact } from '@bxs/contract';
import type { BAccount, BChat, BeeperPort, BUser } from './beeper/port.ts';
import type { Store } from './store.ts';
import { type Clock, parseJson } from './util.ts';

/** How long the list of accounts is believed: accounts come and go rarely. */
const ACCOUNTS_MS = 5 * 60_000;
/** How long one account is waited for: a slow network must not hold up the rest. */
const ANSWER_MS = 4_000;
/** Fewer letters than this find too many people to be worth asking every account. */
const MIN_QUERY = 2;
const PER_ACCOUNT = 8;

/**
 * Who a chat can be started with: Beeper's contacts, account by account. Only
 * ever reads. For a phone number, an email address or an @username Beeper also
 * asks the network whether that person is on it; nothing else leaves the machine.
 */
export class Contacts {
  private accounts: { at: number; items: BAccount[] } | null = null;

  constructor(
    private readonly port: BeeperPort,
    private readonly store: Store,
    private readonly clock: Clock,
  ) {}

  private async listed(): Promise<BAccount[]> {
    const now = this.clock.now();
    if (this.accounts && now - this.accounts.at < ACCOUNTS_MS) return this.accounts.items;
    const items = await this.port.listAccounts();
    this.accounts = { at: now, items };
    return items;
  }

  /** The one-to-one chats held, by account and by who they are with: the list id of each. */
  private direct(): Map<string, string> {
    const found = new Map<string, string>();
    const rows = this.store.sql.query<{ id: string; raw: string; merged_into: string | null }, []>('SELECT id, raw, merged_into FROM chats WHERE removed = 0').all();
    for (const row of rows) {
      const raw = parseJson<BChat>(row.raw);
      if (!raw || raw.type === 'group' || typeof raw.accountID !== 'string') continue;
      const people = raw.participants?.items ?? [];
      const other = people.find((u) => typeof u?.id === 'string' && u.isSelf !== true);
      // A chat with oneself (notes to self) has nobody else in it.
      if (!other || people.filter((u) => u.isSelf !== true).length !== 1) continue;
      const key = `${raw.accountID}\n${other.id}`;
      if (!found.has(key)) found.set(key, row.merged_into ?? row.id);
    }
    return found;
  }

  /** Empty when the words are too few, and when Beeper cannot be asked. An account that fails or is slow is left out. */
  async search(q: string): Promise<Contact[]> {
    const query = q.trim();
    if (query.length < MIN_QUERY) return [];
    let accounts: BAccount[];
    try {
      accounts = (await this.listed()).filter((a) => a.status === undefined || a.status === 'connected');
    } catch {
      return [];
    }
    const answers = await Promise.all(
      accounts.map((account) =>
        Promise.race([this.port.searchContacts(account.accountID, query), new Promise<BUser[]>((done) => setTimeout(() => done([]), ANSWER_MS))]).catch(() => [] as BUser[]),
      ),
    );
    const direct = this.direct();
    const out: Contact[] = [];
    answers.forEach((users, i) => {
      const account = accounts[i]!;
      const seen = new Set<string>();
      for (const user of users) {
        if (user.isSelf === true || user.cannotMessage === true || seen.has(user.id) || seen.size >= PER_ACCOUNT) continue;
        seen.add(user.id);
        const handle = user.username || user.phoneNumber || user.email || null;
        out.push({
          account: account.accountID,
          id: user.id,
          name: user.fullName?.trim() || handle || user.id,
          network: account.network ?? account.accountID,
          handle,
          chatId: direct.get(`${account.accountID}\n${user.id}`) ?? null,
        });
      }
    });
    return out;
  }
}

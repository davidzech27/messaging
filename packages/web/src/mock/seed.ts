/** Fictional conversations covering every shape the UI has to render. */
import type { Attachment, Chat, ChatCan, Message, Participant, Reaction, View } from '@bxs/contract';
import { oneLine } from '../model.ts';

export interface SeededChat {
  chat: Chat;
  participants: Participant[];
  messages: Message[];
}

/** [who, minutes ago, text, extra]. who 0 is the user, 1.. are the others in order. */
/** A reaction in a spec need not say who gave it: the chat's other people are filled in, in order. */
type SeedReaction = Pick<Reaction, 'key' | 'count' | 'mine'> & Partial<Reaction>;
type Line = [who: number, minutesAgo: number, text: string, extra?: Partial<Omit<Message, 'reactions'>> & { reactions?: SeedReaction[] }];

interface Spec {
  title: string;
  network: string;
  /** Other members. Present = group chat; absent = DM with `title`. */
  members?: string[];
  lines: Line[];
  chat?: Partial<Chat>;
}

const H = 60;
const D = 24 * H;

const ALL: ChatCan = { send: true, reply: true, react: true, edit: true, delete: true, deleteWithin: null };
const CAN: Record<string, Partial<ChatCan>> = {
  iMessage: { edit: false, delete: false },
  Instagram: { edit: false },
  LinkedIn: { react: false, edit: false, delete: false },
  SMS: { reply: false, react: false, edit: false, delete: false },
};
const READ_ONLY: ChatCan = { send: false, reply: false, react: false, edit: false, delete: false, deleteWithin: null };

/** A flat coloured picture as a data url: the mock has no server to fetch images from. */
function swatch(seed: string, w = 4, h = 3): string {
  let n = 0;
  for (const c of seed) n = (n * 31 + c.charCodeAt(0)) >>> 0;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}"><rect width="${w}" height="${h}" fill="hsl(${n % 360} 45% 62%)"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const file = (
  kind: Attachment['kind'],
  name: string | null,
  url: string | null = kind === 'image' ? swatch(name ?? 'image') : `/api/assets/${name}`,
): Attachment => ({
  kind,
  name,
  mime: null,
  bytes: null,
  width: kind === 'image' ? 800 : null,
  height: kind === 'image' ? 600 : null,
  url,
});

const LONG =
  'So I finally read the whole lease. The short version is that the notice period is three months, not one, ' +
  'the deposit comes back within six weeks of handing over the keys, and anything we painted has to go back to ' +
  'white unless the next tenant signs off on it in writing. The part about the cellar is vague: it says ' +
  '"storage by arrangement", which the agent reads as "ask first" and I read as "it is ours". There is also a ' +
  'clause about the bikes in the hallway that nobody has ever enforced. I marked up the PDF and can bring a ' +
  'printed copy on Thursday if that is easier than squinting at it on a phone.';

/** A long two-person thread, generated, so paging has something to page through. */
function longThread(): Line[] {
  const theirs = ['did you see this', 'ok', 'hm, not sure', 'that works', 'haha', 'send me the link?', 'on my way', 'later then'];
  const mine = ['yes', 'give me ten minutes', 'which one', 'sounds good', 'no rush', 'will check tonight', 'done', 'thanks'];
  const lines: Line[] = [];
  for (let i = 0; i < 260; i++) {
    // Bursts of three a few minutes apart, a few hours between bursts, the two taking turns.
    const burst = Math.floor(i / 3);
    const who = burst % 2;
    const minutesAgo = (86 - burst) * 4 * H + (2 - (i % 3)) * 2 + 70;
    lines.push([who, minutesAgo, `${(who ? theirs : mine)[(i * 7) % 8]} (${i + 1})`]);
  }
  return lines;
}

const SPECS: Spec[] = [
  {
    title: 'Mara Lindqvist',
    network: 'WhatsApp',
    chat: { unreadCount: 2 },
    lines: [
      [1, 3 * H, 'are we still on for saturday?'],
      [0, 2 * H + 50, 'yes! the 10:40 train gets in just before noon', { seen: true }],
      [1, 2 * H + 48, 'perfect', { reactions: [{ key: '👍', count: 1, mine: true }] }],
      [1, 4, 'bring the good coffee'],
      [1, 3, 'and the charger you borrowed 🙃'],
    ],
  },
  {
    title: 'Flat 4B',
    network: 'WhatsApp',
    members: ['Ines Okafor', 'Luca Moretti', 'Hanna Sato'],
    chat: { unreadCount: 5, muted: true },
    lines: [
      [1, D + 2 * H, 'Ines Okafor added Hanna Sato', { kind: 'notice' }],
      [3, D + H, 'hi all 👋'],
      [2, 5 * H, 'the boiler is making the noise again'],
      [2, 5 * H - 1, '', { kind: 'media', attachments: [file('video', 'boiler.mp4')] }],
      [1, 4 * H, 'I can call the landlord tomorrow', { replyToId: '$1.2', replyToText: 'the boiler is making the noise again' }],
      [1, 4 * H - 1, 'they said before ten', { replyToId: '$1.2', replyToText: 'the boiler is making the noise again' }],
      [0, 3 * H + 30, 'thank you. I am home after 6 if someone needs to let them in'],
      [3, 40, 'who took my oat milk', { reactions: [{ key: '😂', count: 2, mine: false }, { key: '👀', count: 1, mine: false }] }],
      [2, 38, 'not me'],
      [1, 12, LONG],
    ],
  },
  {
    title: 'Tobias Renner',
    chat: { labels: ['work', 'friend'] },
    network: 'WhatsApp',
    lines: [
      [1, 6 * H, 'can you send the invoice again? the first one had the wrong month'],
      [0, 5 * H + 40, 'sure, one sec'],
      [0, 5 * H + 39, '', { kind: 'media', attachments: [file('file', 'invoice-october.pdf')], seen: true }],
      [1, 5 * H, 'got it, thanks'],
      [0, 25, 'did the payment go through on your side?', { delivery: 'failed', error: 'WhatsApp disconnected' }],
    ],
  },
  {
    title: 'Ines Okafor',
    network: 'Signal',
    chat: { draft: 'Thursday works, but can we' },
    lines: [
      [1, D + 3 * H, 'dinner this week?'],
      [0, D + 2 * H, 'yes please'],
      [1, 50, 'thursday or friday. you pick'],
    ],
  },
  {
    title: 'Jonas Weber',
    network: 'Telegram',
    lines: longThread(),
  },
  {
    title: 'Climbing crew',
    network: 'Signal',
    members: ['Kenji Mori', 'Sofia Alvarez', 'Oskar Nyberg', 'Rhea Banerjee'],
    chat: { unreadCount: 1 },
    lines: [
      [2, 2 * D, 'gym on wednesday?'],
      [1, 2 * D - 20, 'in'],
      [4, 2 * D - 15, 'in, but late'],
      [0, 2 * D - 10, 'in'],
      [3, 80, '', { kind: 'media', attachments: [file('image', 'topo-sector-b.jpg'), file('image', 'topo-sector-c.jpg')] }],
      [3, 79, 'new routes are up'],
      [1, 70, '🔥🔥🔥'],
    ],
  },
  // One person on two networks, as Beeper merges them: two chats (the WhatsApp one is at the end, so ids keep their places), one row with a tab for each.
  {
    title: 'Priya Raman',
    network: 'iMessage',
    lines: [
      [1, 3 * D, 'landed. the flight was fine'],
      [0, 3 * D - 30, 'welcome back!', { reactions: [{ key: '\u2764\ufe0f', count: 1, mine: false }] }],
      // A thumbs up as the iMessage bridge writes it, with the variation selector: one reaction with 👍.
      [0, 3 * D - 31, 'the jet lag is real', { reactions: [{ key: '\u{1F44D}\ufe0f', count: 1, mine: false }] }],
    ],
  },
  {
    title: 'نور حداد',
    network: 'WhatsApp',
    lines: [
      [1, 5 * H, 'مرحبا! كيف حالك اليوم؟'],
      [0, 4 * H + 50, 'بخير، شكرا. وأنت؟'],
      [1, 4 * H + 40, 'تمام. نلتقي at 5pm قرب المحطة؟'],
      [0, 4 * H + 30, 'ok, see you there'],
      [1, 2 * H + 20, 'שלום, מה שלומך? (testing the other keyboard)'],
    ],
  },
  {
    title: '<img src=x onerror=alert(1)>',
    network: 'Telegram',
    members: ['<b>Mallory</b>', 'Bob <script>alert(1)</script>'],
    chat: { unreadCount: 3 },
    lines: [
      [1, 3 * H, '<img src=x onerror=alert(1)>'],
      [1, 3 * H - 1, '<script>window.__pwned = 1</script>'],
      [2, 3 * H - 2, '"><svg onload=alert(2)>', { replyToId: '$8.0', replyToText: '<img src=x onerror=alert(1)>' }],
      [2, 3 * H - 3, 'javascript:alert(3) and [click](javascript:alert(4))'],
      [1, 3 * H - 4, 'https://example.com/?q=<script>alert(5)</script>&x="onmouseover="alert(6)'],
      [1, 3 * H - 5, '&lt;b&gt;entities&lt;/b&gt; &amp; such', { reactions: [{ key: '<i>x</i>', count: 2, mine: false }] }],
      [2, 3 * H - 6, '', { kind: 'media', attachments: [file('image', '<b>bold</b>.png', 'javascript:alert(7)')] }],
      [1, 3 * H - 7, 'a real link: https://example.com/path?x=1, and a bare www.example.com.'],
    ],
  },
  {
    title: 'Luca Moretti',
    network: 'iMessage',
    lines: [
      [1, 7 * H, 'x'.repeat(40) + 'https://example.com/' + 'a/very/long/path/'.repeat(14) + 'end'],
      [0, 7 * H - 5, 'that link is a crime'],
      [1, 7 * H - 6, 'Supercalifragilisticexpialidocious' + 'ness'.repeat(60)],
      [1, 6 * H, '👩‍👩‍👧‍👦 🏳️‍🌈 👍🏽 🇸🇪 — all one glyph each, in theory'],
      [1, 6 * H - 1, 'three\nseparate\nlines'],
    ],
  },
  {
    title: 'Hanna Sato',
    chat: { labels: ['work'] },
    network: 'Signal',
    lines: [
      [0, 9 * H, 'I deleted the wrong one, ignore that', { deleted: true, text: '' }],
      [0, 9 * H - 1, 'the keys are under the blue pot', { edited: true, seen: true, history: ['the keys are under the mat', 'the keys are under the red pot'] }],
      [1, 9 * H - 2, 'thursday then, not friday', { edited: true, history: ['friday then'] }],
      [1, 8 * H, '🙏'],
    ],
  },
  {
    title: 'Amélie Fournier',
    network: 'Instagram',
    lines: [
      [
        1,
        11 * H + 5,
        'the cabin from last year is free again https://www.example.com/cabins/lakeside',
        {
          links: [
            {
              url: 'https://www.example.com/cabins/lakeside',
              title: 'Lakeside cabin, sleeps four',
              summary: 'A fictional cabin by a fictional lake, with a stove and a rowing boat.',
              domain: 'example.com',
              image: swatch('lakeside', 16, 9),
            },
          ],
        },
      ],
      [1, 11 * H, 'that photo from the lake!! send it to me'],
      [0, 10 * H, 'tonight, promise'],
    ],
  },
  { title: 'Kenji Mori', network: 'Signal', lines: [[0, 14 * H, 'rope is in my car'], [1, 13 * H, 'ok. I have the quickdraws']] },
  {
    title: 'Book club',
    network: 'WhatsApp',
    members: ['Sofia Alvarez', 'Theo Laurent', 'Rhea Banerjee'],
    lines: [
      [1, D + 5 * H, 'next one is "The Dispossessed", chapters 1 to 6'],
      [2, D + 4 * H, 'I have a spare copy if anyone needs it'],
      [3, D + 3 * H, 'me please'],
    ],
  },
  { title: 'Mum', network: 'WhatsApp', lines: [[1, D + 7 * H, 'call me when you have a minute, nothing urgent'], [0, D + 6 * H, 'tonight after eight?'], [1, D + 6 * H - 5, 'lovely']] },
  { title: 'Oskar Nyberg', network: 'Telegram', lines: [[1, 2 * D + 2 * H, 'the van is booked for the 14th'], [0, 2 * D + H, 'you are a hero']] },
  { title: 'Sofia Alvarez', network: 'WhatsApp', lines: [[0, 2 * D + 6 * H, 'did you find your jacket?'], [1, 2 * D + 5 * H, 'it was in the car the whole time']] },
  {
    title: 'Standup',
    network: 'Slack',
    members: ['Rhea Banerjee', 'Theo Laurent', 'Dana Whitlock'],
    lines: [
      [1, 3 * D + 2 * H, 'moving standup to 9:45 this week'],
      [3, 3 * D + H, 'fine by me'],
      [2, 3 * D + 30, 'same'],
    ],
  },
  { title: 'Theo Laurent', network: 'Slack', lines: [[1, 3 * D + 8 * H, 'review when you can: https://example.com/pull/418'], [0, 3 * D + 7 * H, 'looking now']] },
  { title: 'Rhea Banerjee', network: 'LinkedIn', lines: [[1, 4 * D, 'Congratulations on the new role!'], [0, 4 * D - H, 'thank you, Rhea']] },
  { title: 'Dana Whitlock', network: 'iMessage', lines: [[1, 5 * D, 'left your book with the neighbour'], [0, 5 * D - 20, 'thanks!']] },
  { title: 'Mr. Okonkwo', network: 'SMS', lines: [[1, 6 * D, 'Plumber is coming Tuesday between 8 and 12.'], [0, 6 * D - 30, 'Thank you. Someone will be home.']] },
  { title: 'Parcel updates', network: 'Telegram', chat: { can: READ_ONLY }, lines: [[1, 8 * D, 'Your parcel was handed to the carrier.'], [1, 7 * D, 'Your parcel is out for delivery.']] },
  { title: 'Elif Demir', network: 'WhatsApp', lines: [[1, 12 * D, 'happy birthday!! 🎂'], [0, 12 * D - H, 'thank you ❤️']] },
  { title: 'Marcus Bell', network: 'Signal', chat: { labels: ['friend', 'tools'], notes: 'Borrowed the drill in October.' }, lines: [[0, 40 * D, 'still have that drill?'], [1, 39 * D, 'yes, come by whenever']] },
  { title: 'Old flatmates', network: 'WhatsApp', members: ['Elif Demir', 'Marcus Bell'], lines: [[1, 400 * D, 'reunion next year?'], [2, 399 * D, 'always']] },
  { title: 'Marcus Bell', network: 'Instagram', lines: [[1, 500 * D, 'is this still your account?']] },
  {
    // Your own messages answering your own: a reply straight under what it answers, and one further down.
    title: 'Saved Messages',
    network: 'Telegram',
    lines: [
      [0, 600 * D + 9, 'first note'],
      [0, 600 * D + 8, 'second note'],
      [0, 600 * D + 7, 'more on the second', { replyToId: '$27.1', replyToText: 'second note' }],
      [0, 600 * D + 6, 'more on the first', { replyToId: '$27.0', replyToText: 'first note' }],
    ],
  },
  {
    // One-to-one, every shape a reply takes: straight under what it answers (both ways round), and further down (both ways round).
    title: 'Sanna Virtanen',
    network: 'Signal',
    lines: [
      // Long ago, and long: a quote of three lines, cut short, as in Messages.
      [0, 3 * D, 'Just one agent per profile. It has a python tool with a persistent environment with various functions provided. One to get next record. One to get input from the user. One to return control to the agent with context attached. One to answer a yes or no question about text. One to start a subagent (not parallel, just to preserve context of main thread). Each event being processed should be contextualized with a subtimeline of preceding events, each one already processed.'],
      [1, 3 * D - 600, 'the other thing first'],
      [1, 2 * D, 'Rich text', { replyToId: '$28.0', replyToText: 'Just one agent per profile. It has a python tool with a persistent environment with various functions provided. One to get next record. One to get input from the user. One to return control to the agent with context attached. One to answer a yes or no question about text. One to start a subagent (not parallel, just to preserve context of main thread). Each event being processed should be contextualized with a subtimeline of preceding events, each one already processed.' }],
      [1, 2 * H + 30, 'are you around on friday?'],
      [0, 2 * H + 29, 'yes, from four', { replyToId: '$28.3', replyToText: 'are you around on friday?' }],
      [1, 2 * H + 20, 'can you get the projector?'],
      [1, 2 * H + 19, 'and the long cable'],
      [1, 2 * H + 18, '', { kind: 'media', attachments: [file('image', 'room-plan.jpg')] }],
      [0, 2 * H + 10, 'which room is it'],
      [1, 2 * H + 9, 'the one upstairs, by the kitchen', { replyToId: '$28.8', replyToText: 'which room is it' }],
      [0, 2 * H + 5, 'will do', { replyToId: '$28.5', replyToText: 'can you get the projector?', reactions: [{ key: '🙏', count: 1, mine: false }] }],
      [0, 2 * H + 4, 'the cable is in my bag already', { replyToId: '$28.6', replyToText: 'and the long cable' }],
      [0, 2 * H + 3, 'that plan is upside down, by the way', { replyToId: '$28.7', replyToText: null }],
      [1, 100, 'ha, so it is', { replyToId: '$28.12', replyToText: 'that plan is upside down, by the way' }],
      [1, 99, 'thanks for the projector', { replyToId: '$28.10', replyToText: 'will do' }],
      [1, 98, 'see you friday'],
    ],
  },
  {
    // A group, where threads cross: several people answering one message, two threads interleaved, answers to answers.
    title: 'Supper on the 28th',
    network: 'WhatsApp',
    members: ['Petra Novak', 'Milo Brandt', 'Yusuf Adeyemi'],
    lines: [
      [1, 3 * H + 30, 'who is cooking on the 28th?'],
      [3, 3 * H + 28, 'and what time do we start?'],
      [2, 3 * H + 20, 'I can do the roast', { replyToId: '$29.0', replyToText: 'who is cooking on the 28th?' }],
      [2, 3 * H + 19, 'something with mushrooms on the side', { replyToId: '$29.0', replyToText: 'who is cooking on the 28th?' }],
      [0, 3 * H + 10, 'seven works for me', { replyToId: '$29.1', replyToText: 'and what time do we start?', reactions: [{ key: '👍', count: 2, mine: false }, { key: 'party-parrot', count: 1, mine: false, by: [{ name: 'Yusuf Adeyemi', avatar: null, isMe: false }], image: swatch('party-parrot', 1, 1) }] }],
      [0, 3 * H + 9, 'I will get the wine', { replyToId: '$29.0', replyToText: 'who is cooking on the 28th?' }],
      [3, 3 * H + 5, 'seven it is', { replyToId: '$29.4', replyToText: 'seven works for me' }],
      [1, 3 * H, 'red, please', { replyToId: '$29.5', replyToText: 'I will get the wine' }],
      [1, 3 * H - 1, 'and bread if you pass the bakery'],
      [0, 110, 'on it', { replyToId: '$29.8', replyToText: 'and bread if you pass the bakery' }],
      [2, 105, 'I can fetch the bread, I am next door to the bakery anyway', { replyToId: '$29.8', replyToText: 'and bread if you pass the bakery' }],
      [3, 104, 'dessert is on me'],
      [3, 103, 'unless someone objects to pears', { replyToId: '$29.11', replyToText: 'dessert is on me' }],
      [1, 102, 'pears are fine', { replyToId: '$29.11', replyToText: 'dessert is on me' }],
    ],
  },

  { title: 'Greta Holm', network: 'WhatsApp', chat: { archived: true }, lines: [[1, 2 * D, 'can you look over my cover letter this week?']] },
  { title: 'Dentist', network: 'SMS', chat: { archived: true }, lines: [[1, 3 * D, 'Reminder: please confirm your appointment on the 21st.']] },

  { title: 'Anton Reyes', network: 'WhatsApp', chat: { archived: true }, lines: [[1, 9 * D, 'thanks for the lift'], [0, 9 * D - 10, 'any time']] },
  { title: 'Wedding planning', network: 'WhatsApp', members: ['Mara Lindqvist', 'Anton Reyes'], chat: { archived: true }, lines: [[1, 20 * D, 'seating chart is final'], [2, 20 * D - H, 'finally']] },
  { title: 'Nadia Karim', network: 'Instagram', chat: { archived: true }, lines: [[1, 30 * D, '', { kind: 'media', attachments: [file('image', null)] }]] },
  { title: 'Car share', network: 'Signal', members: ['Oskar Nyberg', 'Kenji Mori'], chat: { archived: true }, lines: [[0, 45 * D, 'fuel is topped up'], [1, 45 * D - 30, '👍']] },

  { title: 'Bank alerts', network: 'SMS', chat: { lowPriority: true, can: READ_ONLY }, lines: [[1, D, 'A payment of 42.10 was made with your card ending 0000.']] },
  { title: 'City library', network: 'SMS', chat: { lowPriority: true }, lines: [[1, 4 * D, 'Two items are due back on Friday.']] },
  { title: 'Gym', network: 'WhatsApp', chat: { lowPriority: true, unreadCount: 1 }, lines: [[1, 6 * D, 'New class schedule from next month.']] },

  {
    // The owner's second reference from Messages: one long thread running down a chat of two, turn and turn about.
    title: 'Odile Ferrand',
    network: 'iMessage',
    lines: [
      [1, 70 * D, 'like "leave the dead horse alone"'],
      [0, 70 * D - 5, 'ha'],
      [1, 69 * D, 'anyway'],
      [1, 68 * D, 'i have only answered two of these', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [1, 68 * D - 1, 'and both were good company', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [0, 68 * D - 2, 'interesting, how many have there been', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [0, 68 * D - 3, 'makes sense', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [1, 68 * D - 4, 'one of them went quiet halfway', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [1, 68 * D - 5, 'the other i am seeing next week', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [0, 68 * D - 6, 'probably less nervous too', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [1, 68 * D - 7, 'many many', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [0, 68 * D - 8, 'wow', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
      [1, 68 * D - 9, 'eight or ten, at a guess', { replyToId: '$39.0', replyToText: 'like "leave the dead horse alone"' }],
    ],
  },
  // Two people with one first name: a single name is not enough to call them one person, so they stay two rows.
  { title: 'Alex', network: 'WhatsApp', lines: [[1, 610 * D, 'new number, save it']] },
  { title: 'Alex', network: 'Telegram', lines: [[1, 620 * D, 'are you on here?']] },
  // Priya Raman's other platform (see her iMessage chat above).
  {
    title: 'Priya Raman',
    network: 'WhatsApp',
    lines: [
      [1, 2 * H, 'voice note, sorry, hands full'],
      [1, 2 * H - 1, '', { kind: 'media', attachments: [file('audio', null)] }],
    ],
  },
];

/** Core's derivation of `view` (CONTRACT §5). */
export function viewOf(chat: Pick<Chat, 'archived' | 'lowPriority'>): View {
  return chat.archived ? 'archive' : chat.lowPriority ? 'low' : 'inbox';
}

export function seed(now: number): SeededChat[] {
  return SPECS.map((spec, n) => {
    const chatId = `!chat${n}:mock.local`;
    const others = spec.members ?? [spec.title];
    const participants: Participant[] = [
      { id: '@me:mock.local', name: 'Me', isMe: true, avatar: null, chatId: null },
      ...others.map((name, i) => ({ id: `@p${n}.${i}:mock.local`, name, isMe: false, avatar: null, chatId: null })),
    ];
    const messages = spec.lines.map(([who, minutesAgo, text, extra], i): Message => {
      const ts = now - minutesAgo * 60_000;
      const { id, name, isMe } = participants[who]!;
      return {
        ...blank(chatId, ts, `${String(ts).padStart(15, '0')}.${String(i).padStart(6, '0')}`),
        id: `$${n}.${i}`,
        sender: { id, name, isMe },
        text,
        delivery: isMe ? 'sent' : null,
        ...extra,
        reactions: (extra?.reactions ?? []).map((r) => ({
          by: [
            ...others.slice(0, r.count - (r.mine ? 1 : 0)).map((name) => ({ name, avatar: null, isMe: false })),
            ...(r.mine ? [{ name: participants[0]!.name, avatar: null, isMe: true }] : []),
          ],
          image: null,
          ...r,
        })),
      };
    });
    const last = [...messages].reverse().find((m) => !m.deleted && m.kind !== 'notice');
    // As core does: a group is pictured by the last two others to send, made up to two from its members.
    const faces = new Map<string, { name: string; avatar: string | null }>();
    if (spec.members) {
      for (const m of [...messages].reverse()) if (!m.sender.isMe && !m.deleted && m.kind !== 'notice' && faces.size < 2) faces.set(m.sender.name, { name: m.sender.name, avatar: swatch(m.sender.name, 1, 1) });
      for (const name of others) if (faces.size < 2) faces.set(name, { name, avatar: null });
    }
    const chat: Chat = {
      id: chatId,
      rev: 0,
      title: spec.title,
      kind: spec.members ? 'group' : 'dm',
      network: spec.network,
      // Every third chat has no picture, so the initials are seen too.
      avatar: n % 3 === 2 ? null : swatch(spec.title, 1, 1),
      faces: [...faces.values()],
      handle: spec.members ? null : spec.title.toLowerCase().replace(/[^a-z0-9]+/g, '.').replace(/^\.|\.$/g, '') || null,
      identity: !spec.members && spec.title.trim().includes(' ') ? [`name:${spec.title.toLowerCase()}`] : [],
      view: 'inbox',
      lastActivity: messages[messages.length - 1]!.ts,
      preview: last
        ? {
            text: oneLine(last.text),
            media: last.text ? null : (last.attachments[0]?.kind ?? null),
            senderName: last.sender.name,
            isMe: last.sender.isMe,
            ts: last.ts,
          }
        : null,
      unreadCount: 0,
      unread: false,
      archived: false,
      pinned: false,
      muted: false,
      lowPriority: false,
      draft: null,
      primary: false,
      notes: '',
      labels: [],
      can: { ...ALL, ...CAN[spec.network] },
      participantCount: participants.length,
      participants: null,
      localOnly: false,
      ...spec.chat,
    };
    chat.unread = chat.unreadCount > 0;
    chat.view = viewOf(chat);
    return { chat, participants, messages };
  });
}

/** A message with every field present and nothing in it. */
export function blank(chatId: string, ts: number, sortKey: string): Message {
  return {
    id: '',
    chatId,
    rev: 0,
    sortKey,
    ts,
    sender: { id: '', name: '', isMe: false },
    text: '',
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
  };
}

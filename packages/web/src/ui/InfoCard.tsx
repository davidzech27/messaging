import type { Chat, Participant } from '@bxs/contract';
import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js';
import { addLabel, mergePeople, removeLabel, saveNotes, makePrimary } from '../actions.ts';
import { api } from '../api.ts';
import { others } from '../model.ts';
import { openChatWith, showTab, splitPlatform, startMerge, toggleHelp } from '../nav.ts';
import { chats } from '../store.ts';
import { Avatar } from './Avatar.tsx';
import { isComposing } from './dom.ts';
import { PlatformIcon } from './Platform.tsx';
import { info, infoAt, infoWho, merging, platformsOf, tabsOf } from './state.ts';

const NOTES_REST_MS = 500;

/** What a label typed by hand becomes: lower case, one word. '' if nothing of it is left. */
export function asLabel(typed: string): string {
  return typed
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** The labels in use that go on from what was typed, best first, leaving out those already there. */
export function labelsFrom(all: readonly string[], typed: string, has: readonly string[], most = 5): string[] {
  const start = typed.trim().toLowerCase();
  return all.filter((l) => l.startsWith(start) && !has.includes(l)).slice(0, most);
}

/** Enter in search while a merge is being made: the person found is merged in, and search closes where it opened. */
export function mergeWith(foundId: string | undefined): void {
  const into = merging.get();
  if (into !== null && foundId !== undefined) void mergePeople(into, foundId);
}

/** How many platforms (a person) or people (a group) the card lists, and the one focus is on. */
function whoOf(chatId: string): { platforms: Chat[]; people: Participant[]; count: number; at: number } {
  const chat = chats.get().get(chatId);
  const platforms = chat?.kind === 'dm' ? platformsOf(chatId) : [];
  const people = chat?.kind === 'group' ? others(chat) : [];
  const count = platforms.length + people.length;
  return { platforms, people, count, at: Math.max(0, Math.min(infoWho.get(), count - 1)) };
}

/** The part focus is on. With nobody listed (a group not read yet), who-it-is is passed over. */
function partOf(chatId: string): 'who' | 'labels' | 'notes' {
  const at = infoAt.get();
  return at === 'who' && whoOf(chatId).count === 0 ? 'labels' : at;
}

/**
 * A key pressed while the card is open (tapped on) and nothing in it is being
 * typed into. It takes every key until it closes:
 *  - `j` `k` move through it: each platform or person, the labels, the note.
 *  - Enter (or `l`) on a platform goes to it, on a person goes to the chat with
 *    them, on the labels or the note types there.
 *  - `m` merges this person with another; `x` splits a platform off: the one
 *    focus is on, else the one showing. As outside the card (nav.ts).
 *  - `h` or Esc closes it (as does `i` again: keys.ts).
 */
export function cardKey(key: string, chatId: string): boolean {
  const who = whoOf(chatId);
  const part = partOf(chatId);
  const toWho = (at: number): void => {
    infoAt.set('who');
    infoWho.set(at);
    requestAnimationFrame(() => document.querySelector('.info-card .who > .focused')?.scrollIntoView({ block: 'nearest' }));
  };
  switch (key) {
    case 'j':
    case 'ArrowDown':
      if (part === 'who' && who.at < who.count - 1) toWho(who.at + 1);
      else infoAt.set(part === 'who' ? 'labels' : 'notes');
      break;
    case 'k':
    case 'ArrowUp':
      if (part === 'notes') infoAt.set('labels');
      else if (part === 'labels' && who.count > 0) toWho(who.count - 1);
      else if (part === 'who' && who.at > 0) toWho(who.at - 1);
      break;
    case 'l':
    case 'Enter':
      if (part !== 'who') document.querySelector<HTMLElement>(part === 'labels' ? '.info-card .labels input' : '.info-card .notes textarea')?.focus();
      else if (who.platforms[who.at]) showTab(who.platforms[who.at]!.id);
      else if (who.people[who.at]) void openChatWith(who.people[who.at]!);
      break;
    case 'h':
    case 'Escape':
      info.set(null);
      break;
    case 'm':
      startMerge(chatId);
      break;
    case 'p': {
      const target = (part === 'who' ? who.platforms[who.at] : undefined) ?? chats.get().get(chatId);
      if (target) makePrimary(target);
      break;
    }
    case 'x':
      splitPlatform(chatId, part === 'who' ? who.platforms[who.at]?.id : undefined);
      break;
    case '?':
      toggleHelp();
      break;
  }
  return true;
}

/**
 * Who the person (or group) on screen is, and what the user keeps about them,
 * which no network ever sees. At the top a person's platforms, the one showing
 * in ink (a click goes to one), or a group's people; then their labels and a
 * note. Laid over the thread by `i`: held, a glance that goes on release;
 * tapped, it stays and can be typed into.
 */
export function InfoCard(props: { chatId: string }) {
  const chatId = props.chatId;
  let notes!: HTMLTextAreaElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const group = createMemo(() => platformsOf(chatId));
  const person = createMemo(() => chats.get().get(chatId)?.kind === 'dm');
  const labels = createMemo(() => [...new Set(group().flatMap((c) => c.labels))]);
  /** A group's people. Known once the chat itself has been fetched (sync.ts). */
  const members = createMemo(() => others(chats.get().get(chatId)));
  const open = (): boolean => info.get()?.mode === 'open';
  const on = (at: 'labels' | 'notes'): boolean => open() && partOf(chatId) === at;
  /** The platform or person focus is on, by its place in the list. */
  const onWho = (i: number): boolean => open() && partOf(chatId) === 'who' && whoOf(chatId).at === i;
  const takeWho = (i: number): void => {
    const c = info.get();
    infoAt.set('who');
    infoWho.set(i);
    if (c && c.mode !== 'open') info.set({ ...c, mode: 'open' });
  };
  const [typed, setTyped] = createSignal('');
  const [known, setKnown] = createSignal<string[]>([]);
  const offered = createMemo(() => (typed().trim() === '' ? [] : labelsFrom(known(), typed(), labels())));

  const save = (): void => {
    clearTimeout(timer);
    timer = undefined;
    saveNotes(chatId, notes.value);
  };
  onSettled(() => {
    notes.value = untrack(() => group().map((c) => c.notes).filter(Boolean).join('\n\n'));
    api.labels().then((found) => setKnown(found.labels), () => {});
    // Closing with a note still unsaved saves it.
    return () => {
      if (timer !== undefined) save();
    };
  });

  const add = (label: string, field: HTMLInputElement): void => {
    if (label === '' || !addLabel(chatId, label)) return;
    if (!known().includes(label)) setKnown([...known(), label]);
    field.value = '';
    setTyped('');
  };
  const onLabelKey = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    const field = e.currentTarget as HTMLInputElement;
    switch (e.key) {
      case 'Tab':
        // The first of what is offered, else what was typed as it is.
        add(offered()[0] ?? asLabel(field.value), field);
        break;
      case 'Enter':
      case ' ':
        add(asLabel(field.value), field);
        break;
      case 'Backspace': {
        const last = labels().at(-1);
        if (field.value !== '' || last === undefined) return;
        removeLabel(chatId, last);
        break;
      }
      case 'Escape':
        field.blur();
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };
  const onNotesKey = (e: KeyboardEvent): void => {
    if (e.key !== 'Escape' || isComposing(e)) return;
    e.preventDefault();
    e.stopPropagation();
    notes.blur();
  };
  /** A click inside a peek makes it stay, on what was clicked. */
  const take = (at: 'labels' | 'notes'): void => {
    const c = info.get();
    infoAt.set(at);
    if (c && c.mode !== 'open') info.set({ ...c, mode: 'open' });
  };

  return (
    <aside class={{ 'info-card': true, open: open() }} aria-label="Platforms, labels and notes">
      <Show
        when={person()}
        fallback={
          <Show when={members().length > 0}>
            <section class="who members">
              <For each={members()} keyed={(p) => p.id}>
                {(p, i) => (
                  <div
                    class={{ reach: true, member: true, focused: onWho(i()) }}
                    onClick={() => {
                      takeWho(i());
                      void openChatWith(p());
                    }}
                  >
                    <Avatar src={p().avatar} name={p().name} />
                    <bdi>{p().name}</bdi>
                  </div>
                )}
              </For>
            </section>
          </Show>
        }
      >
        <section class="who">
          <For each={group()} keyed={(c) => c.id}>
            {(c, i) => (
              <div
                class={{ reach: true, on: c().id === chatId, focused: onWho(i()) }}
                onClick={() => {
                  takeWho(i());
                  showTab(c().id);
                }}
              >
                <PlatformIcon network={c().network} />
                <span>{c().network}</span>
                <Show when={c().handle}>{(handle) => <bdi class="muted">{handle()}</bdi>}</Show>
                <Show when={c().primary}>
                  <span class="primary">primary</span>
                </Show>
              </div>
            )}
          </For>
        </section>
      </Show>
      <section class={{ labels: true, focused: on('labels') }} onMouseDown={() => take('labels')}>
        <For each={labels()}>
          {(label) => (
            <span class="tag" title={open() ? 'Remove' : undefined} onClick={() => open() && removeLabel(chatId, label)}>
              {label}
            </span>
          )}
        </For>
        <input
          placeholder={labels().length > 0 ? '' : on('labels') ? 'Add a label' : 'No labels'}
          readonly={!open()}
          tabindex={open() ? 0 : -1}
          spellcheck={false}
          autocapitalize="off"
          onInput={(e) => setTyped(e.currentTarget.value)}
          onKeyDown={onLabelKey}
          onFocus={() => take('labels')}
        />
      </section>
      <Show when={offered().length > 0}>
        <div class="offered">
          <For each={offered()} keyed={false}>
            {(label, i) => <span class={{ tag: true, focused: i === 0 }}>{label()}</span>}
          </For>
        </div>
      </Show>
      <section class={{ notes: true, focused: on('notes') }} onMouseDown={() => take('notes')}>
        <textarea
          ref={notes}
          placeholder={on('notes') ? 'Anything worth remembering' : 'No notes'}
          readonly={!open()}
          tabindex={open() ? 0 : -1}
          dir="auto"
          onInput={() => {
            clearTimeout(timer);
            timer = setTimeout(save, NOTES_REST_MS);
          }}
          onBlur={() => timer !== undefined && save()}
          onKeyDown={onNotesKey}
          onFocus={() => take('notes')}
        />
      </section>
    </aside>
  );
}

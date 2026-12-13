import { createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js';
import type { Chat } from '@bxs/contract';
import { addLabel, mergePeople, removeLabel, saveNotes, splitOff } from '../actions.ts';
import { api } from '../api.ts';
import { focusChat, openSearch, showTab, toggleHelp } from '../nav.ts';
import { isComposing } from './dom.ts';
import { PlatformIcon } from './Platform.tsx';
import { merging, profileAt, showProfile, tabsOf } from './state.ts';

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

interface Item {
  kind: 'platform' | 'labels' | 'notes';
  chat?: Chat;
}

/** What focus can rest on inside a profile, top to bottom: a person's platforms, then labels, then notes. */
function itemsOf(chatId: string): Item[] {
  const group = tabsOf(chatId);
  const person = group[0]?.kind === 'dm';
  return [...(person ? group.map((chat): Item => ({ kind: 'platform', chat })) : []), { kind: 'labels' }, { kind: 'notes' }];
}

/**
 * A key pressed while a profile is on screen and nothing in it is being typed
 * into. False: not taken (the row's own keys then apply).
 *  - On the row: `l` or Enter goes in, onto the first item.
 *  - Inside: `j` `k` move; Enter (or `l`) on a platform goes to it, on the labels
 *    or the notes starts typing there; `m` merges this person with another, found
 *    by search; `x` splits the focused platform off as a person of its own;
 *    `h` or Esc goes back to the row. A group has no platforms, so no `m` or `x`.
 */
export function profileKey(key: string, chatId: string): boolean {
  const at = profileAt.get();
  const items = itemsOf(chatId);
  if (at === null) {
    if (key === 'l' || key === 'Enter') {
      profileAt.set(0);
      return true;
    }
    // There are no messages and no message box behind a profile.
    return key === 'r' || key === 'J' || key === 'K';
  }
  const item = items[Math.min(at, items.length - 1)];
  const person = items[0]?.kind === 'platform';
  switch (key) {
    case 'j':
    case 'ArrowDown':
      profileAt.set(Math.min(at + 1, items.length - 1));
      return true;
    case 'k':
    case 'ArrowUp':
      profileAt.set(Math.max(at - 1, 0));
      return true;
    case 'h':
    case 'Escape':
      profileAt.set(null);
      return true;
    case 'l':
    case 'Enter':
      if (item?.kind === 'platform' && item.chat) showTab(item.chat.id);
      else document.querySelector<HTMLElement>(item?.kind === 'labels' ? '.profile .labels input' : '.profile .notes textarea')?.focus();
      return true;
    case 'm':
      if (person) {
        merging.set(chatId);
        openSearch();
      }
      return true;
    case 'x':
      if (item?.kind === 'platform' && item.chat && items.filter((i) => i.kind === 'platform').length > 1) {
        // The person stays on screen, on their profile: if it is the platform showing that goes, another shows.
        const stay = item.chat.id === chatId ? items.find((i) => i.kind === 'platform' && i.chat?.id !== chatId)?.chat?.id ?? chatId : chatId;
        if (stay !== chatId) focusChat(stay);
        profileAt.set(0);
        void splitOff(item.chat).then(() => showProfile(stay, true));
      }
      return true;
    case '?':
      toggleHelp();
      return true;
  }
  return true;
}

/** Enter in search while a merge is being made: the person found is merged in, and search closes where it opened. */
export function mergeWith(foundId: string | undefined): void {
  const into = merging.get();
  if (into !== null && foundId !== undefined) void mergePeople(into, foundId);
}

/**
 * A person's (or a group's) profile: the last tab, after their platforms. What
 * the user keeps about them, which no network ever sees: their platforms (a
 * person's only), their labels, and a note.
 */
export function Profile(props: { chatId: string }) {
  const chatId = props.chatId;
  let notes!: HTMLTextAreaElement;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const group = createMemo(() => tabsOf(chatId));
  const items = createMemo(() => itemsOf(chatId));
  const person = createMemo(() => group()[0]?.kind === 'dm');
  const labels = createMemo(() => [...new Set(group().flatMap((c) => c.labels))]);
  const on = (kind: Item['kind'], i = 0): boolean => {
    const at = profileAt.get();
    return at !== null && items()[at]?.kind === kind && (kind !== 'platform' || at === i);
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
    // Leaving with a note still unsaved saves it.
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
  const focusItem = (kind: Item['kind'], i = 0): void => {
    const at = items().findIndex((item, n) => item.kind === kind && (kind !== 'platform' || n === i));
    if (at >= 0) profileAt.set(at);
  };

  return (
    <div class="profile">
      <Show when={person()}>
        <section>
          <h3>Platforms</h3>
          <For each={group()} keyed={(c) => c.id}>
            {(c, i) => (
              <div class={{ item: true, focused: on('platform', i()) }} onClick={() => showTab(c().id)}>
                <PlatformIcon network={c().network} />
                <span class="strong">{c().network}</span>
                <Show when={c().handle}>{(handle) => <bdi class="muted">{handle()}</bdi>}</Show>
              </div>
            )}
          </For>
          <p class="hint muted small">m merges this person with another · x splits the focused platform off</p>
        </section>
      </Show>
      <section class={{ labels: true, focused: on('labels') }} onClick={() => focusItem('labels')}>
        <h3>Labels</h3>
        <div class="field">
          <For each={labels()}>
            {(label) => (
              <span class="tag" title="Remove" onClick={() => removeLabel(chatId, label)}>
                {label}
              </span>
            )}
          </For>
          <input
            placeholder={labels().length === 0 ? 'Add a label' : ''}
            spellcheck={false}
            autocapitalize="off"
            onInput={(e) => setTyped(e.currentTarget.value)}
            onKeyDown={onLabelKey}
            onFocus={() => focusItem('labels')}
          />
        </div>
        <Show when={offered().length > 0}>
          <div class="offered">
            <For each={offered()} keyed={false}>
              {(label, i) => <span class={{ tag: true, focused: i === 0 }}>{label()}</span>}
            </For>
          </div>
        </Show>
      </section>
      <section class={{ notes: true, focused: on('notes') }}>
        <h3>Notes</h3>
        <textarea
          ref={notes}
          placeholder="Anything worth remembering"
          dir="auto"
          onInput={() => {
            clearTimeout(timer);
            timer = setTimeout(save, NOTES_REST_MS);
          }}
          onBlur={() => timer !== undefined && save()}
          onKeyDown={onNotesKey}
          onFocus={() => focusItem('notes')}
        />
      </section>
    </div>
  );
}

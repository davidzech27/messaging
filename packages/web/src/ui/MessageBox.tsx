import { createEffect, onSettled, Show } from 'solid-js';
import { saveDraft, saveEdit, send, unsend } from '../actions.ts';
import { oneLine, shown, threadMessages } from '../model.ts';
import { backToRow, boxToThread, noteBox } from '../nav.ts';
import { chats, threads } from '../store.ts';
import { followBottom, isComposing } from './dom.ts';
import { arrival, box, editing, fill, focusedMessage, replyTo, threadRoot } from './state.ts';

const DRAFT_SAVE_MS = 400;

/**
 * The textarea is uncontrolled: its value belongs to the browser (and to an IME
 * mid-composition), never to a render.
 */
export function MessageBox(props: { chatId: string }) {
  const chatId = props.chatId;
  let el!: HTMLTextAreaElement;
  let draftTimer: ReturnType<typeof setTimeout> | undefined;
  /** What was in the box when an edit began; it comes back when the edit ends. */
  let aside = '';

  const saveDraftNow = (): void => {
    clearTimeout(draftTimer);
    // While editing, the text is an old message, not a draft.
    if (!editing.get()) saveDraft(chatId, el.value);
  };
  const endEdit = (): void => {
    editing.set(null);
    focusedMessage.set(null);
    fill(el, aside);
  };

  onSettled(() => {
    box.el = el;
    fill(el, chats.get().get(chatId)?.draft ?? '');
    // A jump back into this chat's message box brings the caret with it.
    if (arrival.box) {
      el.focus({ preventScroll: true });
      if (arrival.caret) el.setSelectionRange(arrival.caret[0], arrival.caret[1]);
    }
    arrival.box = false;
    arrival.caret = null;
    return () => {
      saveDraftNow();
      box.el = null;
    };
  });

  // `e` in the transcript hands a message over to be edited here.
  createEffect(
    () => editing.get(),
    (message) => {
      if (!message) return;
      aside = el.value;
      fill(el, message.text);
      el.focus({ preventScroll: true });
    },
  );
  // The line above the textarea comes and goes; stay at the bottom when it does.
  createEffect(
    () => [replyTo.get(), editing.get()],
    () => followBottom(),
  );

  const onInput = (): void => {
    el.style.height = 'auto';
    // scrollHeight leaves out the border; the height being set includes it.
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
    followBottom();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraftNow, DRAFT_SAVE_MS);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    const chat = chats.get().get(chatId);
    const edit = editing.get();
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const text = el.value.trim();
      if (!text || !chat) return;
      if (edit) {
        if (text !== edit.text) saveEdit(edit, text);
        endEdit();
      } else {
        clearTimeout(draftTimer);
        // With a thread focused, what is sent belongs to it: a reply to its newest message.
        const thread = chat.can.reply ? threadMessages(shown(threads.get().get(chatId)?.messages ?? []), threadRoot.get()) : null;
        send(chat, text, replyTo.get() ?? thread?.[thread.length - 1] ?? null);
        replyTo.set(null);
        fill(el, '');
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (edit) endEdit();
      else {
        // One level out: from a thread's message box to the thread, otherwise to the chat row.
        if (!boxToThread(replyTo.get()?.id ?? null)) backToRow();
        replyTo.set(null);
      }
    } else if (e.key.toLowerCase() === 'z' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !edit && el.value === '') {
      // An empty box has no typing to undo, so undo means the last send.
      if (chat && unsend(chat)) e.preventDefault();
    }
  };

  return (
    <footer class="box">
      <Show
        when={editing.get()}
        fallback={
          <Show when={replyTo.get()}>
            {(reply) => (
              <div class="quote">
                <bdi>{oneLine(reply().text) || reply().attachments[0]?.kind}</bdi>
              </div>
            )}
          </Show>
        }
      >
        <div class="editing">Editing</div>
      </Show>
      <textarea
        ref={el}
        rows={1}
        placeholder={chats.get().get(chatId)?.network ?? ''}
        dir="auto"
        onInput={onInput}
        onKeyDown={onKeyDown}
        onFocus={() => {
          focusedMessage.set(null);
          noteBox(el, chatId);
        }}
        onBlur={() => noteBox(el, chatId)}
      />
    </footer>
  );
}

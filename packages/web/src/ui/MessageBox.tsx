import { createEffect, onSettled, Show } from 'solid-js';
import { saveDraft, saveEdit, send, unsend } from '../actions.ts';
import { oneLine } from '../model.ts';
import { endPreview, focusRow, focusTranscript, keepPreview, noteBox } from '../nav.ts';
import { chats } from '../store.ts';
import { caretOnFirstLine, followBottom, isComposing } from './dom.ts';
import { arrival, box, editing, fill, focusedMessage, preview, replyTo } from './state.ts';

const DRAFT_SAVE_MS = 400;
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock']);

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
    // A preview hands the caret over as it begins, and hands it back as it ends.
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

  const onInput = (e: Event): void => {
    // Typing into a previewed chat focuses it. (`fill` also fires input; that is not typing.)
    if (e.isTrusted) keepPreview();
    el.style.height = 'auto';
    el.style.height = `${el.scrollHeight}px`;
    followBottom();
    clearTimeout(draftTimer);
    draftTimer = setTimeout(saveDraftNow, DRAFT_SAVE_MS);
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    const chat = chats.get().get(chatId);
    const edit = editing.get();
    if (preview.get()) {
      // Esc lets a preview go; any other real key means the user is working here now.
      if (e.key === 'Escape') {
        e.preventDefault();
        endPreview();
        return;
      }
      if (!MODIFIERS.has(e.key)) keepPreview();
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const text = el.value.trim();
      if (!text || !chat) return;
      if (edit) {
        if (text !== edit.text) saveEdit(edit, text);
        endEdit();
      } else {
        clearTimeout(draftTimer);
        send(chat, text, replyTo.get());
        replyTo.set(null);
        fill(el, '');
      }
    } else if (e.key === 'Escape') {
      e.preventDefault();
      if (edit) endEdit();
      else {
        replyTo.set(null);
        focusRow();
      }
    } else if (e.key === 'ArrowUp' && !edit && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && caretOnFirstLine(el)) {
      // From the first line there is nowhere up to go but the transcript. The draft stays put.
      e.preventDefault();
      focusTranscript('box');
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
              <div class="muted clip">
                {'> '}
                <bdi>{oneLine(reply().text) || reply().attachments[0]?.kind}</bdi>
              </div>
            )}
          </Show>
        }
      >
        <div class="muted">edit</div>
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

import { pinned } from './state.ts';

const CONTEXT = 28;

/** Scrolls a row's region (list or transcript) just enough to show it, with a line of context. */
export function reveal(el: Element): void {
  const region = el.closest('.list, .transcript');
  if (!region) return;
  const frame = region.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  if (r.top < frame.top + CONTEXT) region.scrollTop += r.top - frame.top - CONTEXT;
  else if (r.bottom > frame.bottom - CONTEXT) region.scrollTop += r.bottom - frame.bottom + CONTEXT;
}

export function atBottom(region: Element): boolean {
  return region.scrollTop + region.clientHeight >= region.scrollHeight - 2;
}

/** Keeps the transcript at the bottom while the user is there. */
export function followBottom(): void {
  const transcript = document.querySelector('.transcript');
  if (pinned.current && transcript) transcript.scrollTop = transcript.scrollHeight;
}

/** keyCode 229: Safari reports the Enter that commits an IME composition this way. */
export function isComposing(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229;
}

/** True when the caret sits on the textarea's first visual line, wrapped lines included. */
export function caretOnFirstLine(el: HTMLTextAreaElement): boolean {
  if (el.selectionStart !== el.selectionEnd) return false;
  const before = el.value.slice(0, el.selectionStart);
  if (before.includes('\n')) return false;
  if (before === '') return true;
  // A long first line may wrap: lay the text before the caret out in a copy and see where it ends.
  const style = getComputedStyle(el);
  const probe = document.createElement('div');
  probe.style.cssText = 'position:absolute;visibility:hidden;white-space:pre-wrap;overflow-wrap:break-word;box-sizing:border-box';
  probe.style.width = `${el.clientWidth}px`;
  probe.style.padding = style.padding;
  probe.style.font = style.font;
  probe.style.letterSpacing = style.letterSpacing;
  probe.textContent = before;
  const caret = probe.appendChild(document.createElement('span'));
  caret.textContent = '\u200b';
  document.body.append(probe);
  const first = caret.offsetTop < parseFloat(style.paddingTop) + parseFloat(style.lineHeight) / 2;
  probe.remove();
  return first;
}

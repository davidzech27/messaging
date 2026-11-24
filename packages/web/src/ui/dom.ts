import { pinned } from './state.ts';

/** vim's scrolloff, for a thread: the focused message keeps this share of the pane clear above and below it. */
const THREAD_MARGIN = 0.25;
/** And for the chat list: this many rows of context either side. */
const LIST_MARGIN_ROWS = 3;

/** Keeps a chat row in view with a few rows of context above and below. */
export function revealRow(el: Element): void {
  const region = el.closest('.list');
  if (!region) return;
  let first = el;
  let last = el;
  for (let i = 0; i < LIST_MARGIN_ROWS; i++) {
    first = first.previousElementSibling ?? first;
    last = last.nextElementSibling ?? last;
  }
  const frame = region.getBoundingClientRect();
  const top = first.getBoundingClientRect().top;
  const bottom = last.getBoundingClientRect().bottom;
  if (bottom - top > frame.height) {
    // The window is too short for that much context: centre the row itself.
    const r = el.getBoundingClientRect();
    region.scrollTop += r.top + r.height / 2 - (frame.top + frame.height / 2);
  } else if (top < frame.top) region.scrollTop += top - frame.top;
  else if (bottom > frame.bottom) region.scrollTop += bottom - frame.bottom;
}

/** Keeps a message within the middle of the transcript. One too tall for that shows its top. */
export function revealMessage(el: Element): void {
  const region = el.closest('.transcript');
  if (!region) return;
  const frame = region.getBoundingClientRect();
  const margin = frame.height * THREAD_MARGIN;
  const r = el.getBoundingClientRect();
  const tall = r.height > frame.height - 2 * margin;
  if (r.top < frame.top + margin || (tall && r.bottom > frame.bottom - margin)) region.scrollTop += r.top - (frame.top + margin);
  else if (r.bottom > frame.bottom - margin) region.scrollTop += r.bottom - (frame.bottom - margin);
}

/**
 * Centres the message's series (the run of bubbles it belongs to), then applies
 * the message's own margins: a series taller than the pane ends up showing the
 * end the focused message is at.
 */
export function revealSeries(el: Element): void {
  const region = el.closest('.transcript');
  const series = el.closest('section');
  if (!region || !series) return;
  const frame = region.getBoundingClientRect();
  const s = series.getBoundingClientRect();
  region.scrollTop += s.top + s.height / 2 - (frame.top + frame.height / 2);
  revealMessage(el);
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

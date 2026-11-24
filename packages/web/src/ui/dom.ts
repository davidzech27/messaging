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

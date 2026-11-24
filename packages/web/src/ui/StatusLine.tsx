import { createMemo, onSettled, Show } from 'solid-js';
import { statusText } from '../model.ts';
import { coreDown, status } from '../store.ts';
import { isComposing } from './dom.ts';
import { flash, prompt, type Prompt } from './state.ts';

/** Bottom-left, and only when there is something to say. */
export function StatusLine() {
  const text = createMemo(() => flash.get()?.text ?? statusText(status.get(), coreDown.get()));
  return (
    <Show
      when={prompt.get()}
      keyed
      fallback={
        <Show when={text()}>
          <footer class={['status', { error: flash.get()?.error }]}>{text()}</footer>
        </Show>
      }
    >
      {(p) => <PromptLine prompt={p} />}
    </Show>
  );
}

function PromptLine(props: { prompt: Prompt }) {
  let input!: HTMLInputElement;
  onSettled(() => {
    input.focus();
  });
  const close = (): void => {
    if (prompt.get() === props.prompt) prompt.set(null);
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (isComposing(e)) return;
    if (e.key === 'Enter') props.prompt.submit(input.value);
    else if (e.key !== 'Escape') return;
    e.preventDefault();
    close();
  };
  return (
    <footer class="status">
      <label>
        {props.prompt.label}
        <input ref={input} onKeyDown={onKeyDown} onBlur={close} />
      </label>
    </footer>
  );
}

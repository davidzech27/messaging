import { render } from '@solidjs/web';
import './styles.css';
import './ui/reactive.ts';
import { installKeys } from './keys.ts';
import { startFollowing } from './nav.ts';
import { startSync } from './sync.ts';
import { App } from './ui/App.tsx';
import { now } from './ui/state.ts';

// Mock mode swaps fetch and EventSource for an in-browser core. Loaded on demand
// so none of it is in the bundle the real app runs.
const mock = new URLSearchParams(location.search).get('mock');
if (mock !== null) (await import('./mock/index.ts')).install(mock);

installKeys();
startFollowing();
startSync();
setInterval(() => now.set(Date.now()), 30_000);
render(() => <App />, document.getElementById('app')!);

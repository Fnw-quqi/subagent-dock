/** @jsxRuntime classic */
/** @jsx h */
import { h, render } from 'preact';
import { DashboardApp } from './app.js';
import { detectAndCreateTransport } from './transport.js';
import { createDashboardStore } from './store.js';

const transport = detectAndCreateTransport();
const store = createDashboardStore(transport);
const root = document.getElementById('app');

if (!root) throw new Error('Dashboard root element is missing.');

render(<DashboardApp store={store} />, root);
void store.start();
window.addEventListener('pagehide', () => store.stop(), { once: true });

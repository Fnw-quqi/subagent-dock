import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { DashboardApp } from './app.js';
import { createDashboardStore } from './store.js';
import { detectAndCreateTransport } from './transport.js';

const transport = detectAndCreateTransport();
const store = createDashboardStore(transport);
const rootEl = document.getElementById('app');

if (!rootEl) {
  throw new Error('Dashboard root element #app is missing.');
}

createRoot(rootEl).render(
  <StrictMode>
    <DashboardApp store={store} />
  </StrictMode>,
);

void store.start();
window.addEventListener('pagehide', () => store.stop(), { once: true });

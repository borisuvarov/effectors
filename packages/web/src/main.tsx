import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
// Both typefaces ship with the site: a visitor's browser asks nobody else for them.
import '@fontsource-variable/stix-two-text/wght.css';
import '@fontsource-variable/stix-two-text/wght-italic.css';
import '@fontsource-variable/source-sans-3/wght.css';
import { App } from './App';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

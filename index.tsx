import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './index.css';

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error("Could not find root element to mount to");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);

const APP_CACHE_VERSION = '2026-12-11-1';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    let reloading = false;
    const triggerCleanReload = () => {
      if (reloading) return;
      if (sessionStorage.getItem('eudorama_sw_reloaded_for') === APP_CACHE_VERSION) return;
      reloading = true;
      sessionStorage.setItem('eudorama_sw_reloaded_for', APP_CACHE_VERSION);
      window.location.reload();
    };

    navigator.serviceWorker.addEventListener('controllerchange', triggerCleanReload);
    navigator.serviceWorker.addEventListener('message', (event) => {
      if (event.data?.type === 'SW_FORCE_RELOAD') {
        triggerCleanReload();
      }
    });

    navigator.serviceWorker
      .register(`${import.meta.env.BASE_URL}sw.js`, { updateViaCache: 'none' })
      .then((registration) => {
        void registration.update();
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            void registration.update();
          }
        });
      })
      .catch((error) => console.error('Falha ao registrar service worker:', error));
  });
}

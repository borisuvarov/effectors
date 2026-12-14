import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The development server from packages/server: the API, sending calls, the faucet.
const serverPort = Number(process.env['EFFECTORS_PORT'] ?? 3001);

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: { '/api': `http://127.0.0.1:${serverPort}` },
  },
  build: { target: 'es2022' },
});

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// Dev: the SPA at :5173 talks to the API at :3000 through this proxy, so cookies stay same-origin.
// The server's ALLOWED_ORIGINS must include http://localhost:5173 (the browser's Origin header is forwarded unchanged).
export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': 'http://127.0.0.1:3000' } },
});

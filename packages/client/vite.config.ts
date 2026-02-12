// packages/client/vite.config.ts
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const backendUrl = process.env.VITE_BACKEND_URL || 'http://localhost:3001';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    host: true,
    hmr: false,
    proxy: {
      '/api': backendUrl,
      '/uploads': backendUrl,
      '/socket.io': {
        target: backendUrl,
        ws: true,
      },
    },
  },
});

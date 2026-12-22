import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const api = `http://127.0.0.1:${process.env.PORT ?? 8080}`;
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: { dedupe: ['yjs', 'react', 'react-dom'] },
  server: { port: 5173, proxy: { '/api': api, '/sync': { target: api, ws: true } } },
  build: { target: 'es2023', chunkSizeWarningLimit: 900 },
});

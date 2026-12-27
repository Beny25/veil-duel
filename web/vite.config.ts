import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Veil Duel demo — static SPA, deployable to Vercel as-is.
export default defineConfig({
  plugins: [react()],
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 4096,
  },
  optimizeDeps: {
    exclude: ['@fhevm/sdk'],
  },
});

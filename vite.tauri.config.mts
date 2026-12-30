import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  optimizeDeps: { exclude: ['monaco-editor'] },
  server: { port: 5217, strictPort: true, watch: { ignored: ['**/src-tauri/**'] } },
  build: { target: 'safari15', outDir: 'src-tauri/gen/frontend', emptyOutDir: true },
  worker: { format: 'es' },
});

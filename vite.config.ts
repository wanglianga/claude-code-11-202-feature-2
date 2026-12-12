import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// 双入口：/index.html 公众看图页，/publisher.html 值班发布端。
// base './' 让产物可在任意静态目录 / 两个批次目录切换时以相对路径加载。
export default defineConfig({
  base: './',
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: {
        viewer: resolve(process.cwd(), 'index.html'),
        publisher: resolve(process.cwd(), 'publisher.html'),
      },
    },
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
  },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// base 必须是 /admin/：产物由现有 BFF 托管在同一端口（`M012` §2.2）
export default defineConfig({
  base: '/admin/',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: {
    // 开发时把接口代理回 BFF，生产不用这一段（R15）
    proxy: { '/admin/api': 'http://127.0.0.1:5180' },
  },
});

import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

/** منفذ الخادم الذي يُوجَّه إليه /api — يتبع API_PORT أو PORT الخاص بالخادم، والافتراضي 4000 */
const apiTarget = process.env.VITE_API_TARGET ?? `http://127.0.0.1:${process.env.API_PORT ?? 4000}`;

/** داخل GitHub Codespaces تصل الطلبات بترويسة Host من نطاق app.github.dev */
const inCodespaces = Boolean(process.env.CODESPACES || process.env.CODESPACE_NAME);

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    // افتراضياً على هذا الجهاز فقط. للوصول من الهاتف داخل الشبكة اضبط VITE_HOST=0.0.0.0
    host: process.env.VITE_HOST === '0.0.0.0' ? true : '127.0.0.1',
    // حماية Vite من DNS rebinding تبقى مفعّلة؛ نسمح فقط بنطاق Codespaces عند العمل داخله
    allowedHosts: inCodespaces ? ['.app.github.dev', '.preview.app.github.dev'] : [],
    proxy: {
      '/api': {
        target: apiTarget,
        // نُبقي Origin الأصلي كما هو: الخادم يتحقق منه (originGuard) ويقبل عنوان Codespaces تلقائياً
        changeOrigin: false,
      },
    },
  },
  build: {
    target: 'es2022',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('react-router') || id.includes('react-dom') || id.includes('/react/')) {
            return 'react';
          }
          if (id.includes('@tanstack')) return 'query';
          return undefined;
        },
      },
    },
  },
});

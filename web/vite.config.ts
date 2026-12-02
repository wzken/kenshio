import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [tailwindcss()],
  esbuild: {
    jsx: 'automatic',
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    outDir: path.resolve(__dirname, '../public'),
    // outDir 在项目根之外，Vite 默认不会清空（旧 hash 资源会无限累积），必须显式打开。
    emptyOutDir: true,
    // 拆 vendor：主包原先 538KB（170KB gzip）把业务代码和依赖塞在一起，
    // 改一行业务代码就要重下整包。这里把所有 node_modules 统一进一个 vendor chunk
    // （**不要**按 react/base-ui/图标再细分：rollup 会报 `Circular chunk: vendor -> vendor-react -> vendor`，
    //  运行时表现为 TDZ 报错 → 控制台白屏，2026-11-21 实测踩过）。
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          return 'vendor';
        },
      },
    },
    assetsDir: 'assets',
    sourcemap: false,
  },
});

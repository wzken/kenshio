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
    // 拆 vendor：把高频核心依赖打进 vendor，而仅在「认知与媒体」懒加载页用到的
    // 图形可视化库（@xyflow / react-force-graph-2d / force-graph / d3）留给懒加载 chunk，
    // 既显著瘦身首屏 vendor 体积，又避免按 react/base-ui 细分引发 Rollup Circular chunk TDZ。
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (
            id.includes('/@xyflow/') ||
            id.includes('\\@xyflow\\') ||
            id.includes('react-force-graph') ||
            id.includes('force-graph') ||
            id.includes('d3-') ||
            id.includes('kapsule') ||
            id.includes('accessor-fn') ||
            id.includes('index-array-by') ||
            id.includes('ngraph')
          ) {
            return undefined;
          }
          return 'vendor';
        },
      },
    },
    assetsDir: 'assets',
    sourcemap: false,
  },
});

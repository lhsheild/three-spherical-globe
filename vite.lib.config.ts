import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';

const entry = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// 库构建：输出 dist/index.js（核心）+ dist/vue.js（Vue 封装），three / vue 作为 peer 依赖不打进包
export default defineConfig({
  build: {
    target: 'esnext',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    lib: {
      entry: {
        index: entry('./src/index.ts'),
        vue: entry('./src/vue/SphericalGlobe.ts'),
      },
      formats: ['es'],
      fileName: (_format, entryName) => `${entryName}.js`,
    },
    rollupOptions: {
      external: ['three', /^three\//, 'vue'],
      output: {
        chunkFileNames: 'chunks/[name]-[hash].js',
      },
    },
  },
});

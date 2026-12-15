import { defineConfig } from 'vite';

// demo 用：AWS Terrarium 高程瓦片无 CORS，经同源代理 /dem → /terrarium 读取像素。
// 实际项目里换成你自己的 DEM 地址即可，不需要这个代理。
const demProxy = {
  '/dem': {
    target: 'https://elevation-tiles-prod.s3.amazonaws.com',
    changeOrigin: true,
    rewrite: (p: string) => p.replace(/^\/dem/, '/terrarium'),
  },
};

export default defineConfig({
  server: { host: '127.0.0.1', port: 5174, proxy: demProxy },
  preview: { host: '127.0.0.1', port: 4174, proxy: demProxy },
  build: { target: 'esnext', chunkSizeWarningLimit: 3000, outDir: 'dist-demo' },
});

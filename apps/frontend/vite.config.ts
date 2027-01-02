import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { localizeTemplates } from './ui-template.js';
import { fileURLToPath, URL } from 'node:url';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { pdfWorkerAsset, servePdfWorker } from '../backend/src/core/pdf-worker.js';

// 开发模式：前端 dev server 把 API 与实时通道请求代理到后端（03 篇）。
const BACKEND = process.env.OWLAGENT_BACKEND || 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [localizeTemplates(), vue(), packPdfWorker()],
  resolve: {
    alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: BACKEND, changeOrigin: true },
      '/socket.io': { target: BACKEND, changeOrigin: true, ws: true },
      '/ws': { target: BACKEND, changeOrigin: true, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    // 第三方库拆成独立 vendor 包（用户 2026-08-15 首屏提速）：库代码几乎不变，拆开后浏览器能长期缓存——
    // 以后改业务代码重新发版，重新打开只需下载变化了的业务包，不用每次重拉整份大包。纯构建配置、业务代码零改动；
    // pdfjs/xlsx/mammoth 本就是动态 import 自动分块，这里收住常驻入口的几家。
    // 性能预算（黑盒报告 BUG-14）：单块超 560KB 构建期必警告——新增大块要么拆要么在评审里说清理由。
    // 现状基线：SkillsPanel ≈535KB（最大块）；预算 = 基线 + 5% 头空间，只许降不许涨（涨超先在 PR 说明里过堂）。
    chunkSizeWarningLimit: 560,
    // Vite 8（rolldown 内核）：分包用 codeSplitting.groups 按包名分组（对象写法的 manualChunks 已不收；advancedChunks 是它的旧名、会打弃用提示）。
    // 2026-09-22 升 Vite 8 时的实测取舍：rolldown 会把「入口和懒加载页面共用」的两个小模块（登录态 stores/auth、接口客户端 api/client）各拆成独立小文件，
    //   再加一个运行时助手小文件——首屏请求数从 5 涨到 8（性能基线门禁判红）。于是把首屏用到的三家库（vue 全家、gsap、markdown-it 及其依赖）并成
    //   一个 vendor 文件（326KB·仍是「库代码几乎不变、长期缓存」那一份），首屏请求回到 6、首屏字节与升级前持平（724577 对 723885·+0.1%）；naive-ui 只在用到它的面板里加载，单独一组。
    rollupOptions: {
      output: {
        codeSplitting: {
          groups: [
            // 繁体与英文各自按需加载，避免切换到一种语言时连带加载另一种。
            { name: 'ui-editors', test: /[\\/]i18n[\\/]messages[\\/](?:studio|docs|rpa|skills|channels)\.ts$/ },
            { name: 'ui-tw-editors', test: /[\\/]i18n[\\/]messages-tw[\\/](?:studio|docs|rpa|skills|channels)\.ts$/ },
            // 对话中的 GLB 仅点击预览才加载。渲染器和几何基础库可独立缓存。
            { name: 'model-math', test: /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.core\.js$/ },
            { name: 'model-render', test: /[\\/]node_modules[\\/]three[\\/]build[\\/]three\.module\.js$/ },
            { name: 'vendor', test: /[\/]node_modules[\/](?:vue|@vue|vue-router|pinia|vue-i18n|@intlify|markdown-it|linkify-it|mdurl|uc\.micro|punycode\.js|entities)[\/]/ },
            { name: 'ui', test: /[\/]node_modules[\/](?:naive-ui|vueuc|seemly|vooks|vdirs|evtd|treemate|css-render|@css-render|async-validator)[\/]/ },
          ],
        },
      },
    },
  },
});

// 只对 PDF.js 的独立脚本预压缩，不增加首屏请求。自行部署到普通静态服务器可设置
// OWLAGENT_PLAIN_ASSETS=1，保留未压缩的 worker；开发服务器直接用原文件。
function packPdfWorker(): Plugin {
  return {
    name: 'owlagent-pdf-worker',
    enforce: 'post',
    generateBundle(_, bundle) {
      if (process.env.OWLAGENT_PLAIN_ASSETS === '1') return;
      for (const [name, asset] of Object.entries(bundle)) {
        if (!pdfWorkerAsset.test(name) || asset.type !== 'asset') continue;
        const source = gzipSync(asset.source, { level: 9 });
        this.emitFile({ type: 'asset', fileName: name + '.gz', source });
        delete bundle[name];
      }
    },
    configurePreviewServer({ config, middlewares }) {
      middlewares.use(servePdfWorker(resolve(config.root, config.build.outDir)));
    },
  };
}

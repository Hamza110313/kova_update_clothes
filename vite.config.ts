import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';
import { defineConfig } from 'vite';

const COMPRESSIBLE_EXT = /\.(?:js|css|html|svg|json|txt|xml|mjs)$/i;

function precompressDirectory(dir: string): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      precompressDirectory(fullPath);
      continue;
    }
    if (!COMPRESSIBLE_EXT.test(entry.name)) continue;
    const raw = fs.readFileSync(fullPath);
    if (raw.length < 256) continue;

    const br = zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    });
    fs.writeFileSync(`${fullPath}.br`, br);

    const gz = zlib.gzipSync(raw, { level: 9 });
    fs.writeFileSync(`${fullPath}.gz`, gz);
  }
}

export default defineConfig(({ command }) => {
  return {
    define:
      command === 'build'
        ? {
            'process.env.NODE_ENV': JSON.stringify('production'),
          }
        : undefined,
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(import.meta.dirname, 'dist');
          const srcAssets = path.resolve(import.meta.dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, { recursive: true, force: true });
          }

          // Inline built stylesheet into index.html to eliminate render-blocking CSS request
          const indexHtmlPath = path.join(distDir, 'index.html');
          if (fs.existsSync(indexHtmlPath)) {
            let html = fs.readFileSync(indexHtmlPath, 'utf8');
            html = html.replace(
              /<link\s+rel="stylesheet"[^>]*href="(\/assets\/[^"]+\.css)"[^>]*>/gi,
              (fullTag, cssHref: string) => {
                const cssPath = path.join(distDir, cssHref.replace(/^\/+/, ''));
                if (!fs.existsSync(cssPath)) return fullTag;
                const cssContent = fs.readFileSync(cssPath, 'utf8');
                fs.writeFileSync(cssPath, '/* inlined in index.html */\n');
                return `<style>${cssContent}</style>`;
              }
            );
            fs.writeFileSync(indexHtmlPath, html);
          }

          if (fs.existsSync(distDir)) {
            precompressDirectory(distDir);
          }
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname, '.'),
      },
    },
    build: {
      target: 'es2020',
      cssMinify: true,
      rolldownOptions: {
        output: {
          manualChunks(id: string) {
            if (
              id.includes('node_modules/react/') ||
              id.includes('node_modules/react-dom/') ||
              id.includes('node_modules/scheduler/')
            ) {
              return 'react-vendor';
            }
            if (id.includes('node_modules/gsap/')) {
              return 'gsap-vendor';
            }
            if (id.includes('node_modules/lucide-react/')) {
              return 'icons-vendor';
            }
            return undefined;
          },
        },
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});

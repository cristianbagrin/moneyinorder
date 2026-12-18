import { defineConfig } from 'vite'
import preact from '@preact/preset-vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  // `MIO_API=http://127.0.0.1:4174 npm run dev`: the UI with sync against a local Worker (`npm run serve`).
  server: process.env.MIO_API ? { proxy: { '/api': process.env.MIO_API } } : undefined,
  plugins: [
    preact(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'apple-touch-icon.png'],
      manifest: {
        name: 'Money in Order',
        short_name: 'Money',
        description: 'A zero-based budget you can keep in your pocket.',
        start_url: '/#/today',
        scope: '/',
        display: 'standalone',
        background_color: '#f6f6f3',
        theme_color: '#f6f6f3',
        icons: [
          { src: 'icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icon-512.png', sizes: '512x512', type: 'image/png' },
          { src: 'icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        // the website (public/site/, served by worker/site.ts) is never part of the installed app
        globIgnores: ['**/*cyrillic*', '**/*vietnamese*', 'site/**', '404.html'],
        // addresses the Worker answers itself: the API, and the website's pages and editor (isSitePath in worker/site.ts)
        navigateFallbackDenylist: [/^\/api\//, /^\/(app|guide|privacy|whats-new|edit|site)(\/|$)/],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
      },
    }),
  ],
})

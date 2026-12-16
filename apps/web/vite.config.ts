import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    // §2 / §11.4 — the plugin was installed but inert. Registered here:
    // precache the app shell for "Add to Home Screen" on iPad Safari.
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg'],
      manifest: {
        name: 'תלם · מערכת אבחון והתפתחות',
        short_name: 'תלם',
        lang: 'he',
        dir: 'rtl',
        display: 'standalone',
        orientation: 'landscape',
        background_color: '#FAF9F5',
        theme_color: '#24494A',
        icons: [
          { src: 'icons/pwa-192.png', sizes: '192x192', type: 'image/png' },
          { src: 'icons/pwa-512.png', sizes: '512x512', type: 'image/png' },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        // Game pictures and sounds: served from the device after the first
        // time (no round trip to ask "did it change?"), and refreshed in the
        // background, so an image replaced under the same name still
        // arrives, one visit later.
        runtimeCaching: [
          {
            urlPattern: ({ url }) =>
              url.pathname.startsWith('/assets/') || url.pathname.startsWith('/api/v1/media/file/'),
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'game-media',
              expiration: { maxEntries: 400, maxAgeSeconds: 60 * 60 * 24 * 30 },
              cacheableResponse: { statuses: [0, 200] },
            },
          },
        ],
      },
    }),
  ],
  server: {
    proxy: {
      '/api': { target: 'http://localhost:3000', changeOrigin: true },
    },
  },
});

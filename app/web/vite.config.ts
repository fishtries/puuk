import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    // The sign-in background and catalog use the same artwork as iOS.
    fs: { allow: [__dirname, path.resolve(__dirname, '../ios/puuk-ios/assets')] },
    proxy: {
      '/api': {
        // FastAPI listens on the server's loopback. Use the HTTPS gateway from dev machines.
        target: process.env.VITE_API_URL || 'https://web.puuk.fun',
        changeOrigin: true,
      },
    },
  },
})

import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { licenses } from './vite-plugin-licenses'

export default defineConfig({
  // licenses(): dist/LICENSE.txt + dist/THIRD-PARTY-LICENSES.txt
  plugins: [react(), licenses()],
  base: '/PDF_Tool/',
  build: {
    // mupdf (the compress engine) uses top-level await, which needs es2022+.
    target: 'es2022',
  },
  optimizeDeps: {
    exclude: ['mupdf'],
  },
  worker: {
    format: 'es',
  },
})

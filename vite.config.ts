import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  plugins: [react()],
  worker: {
    // Bundle workers as ES modules so they can use `import` statements.
    format: 'es',
  },
})

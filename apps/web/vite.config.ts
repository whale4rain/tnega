import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const REACT_VENDOR = /[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/
const MARKDOWN_VENDOR = /[\\/]node_modules[\\/](react-markdown|remark-gfm|remark-[^\\/]+|rehype-[^\\/]+|unified|mdast-util-[^\\/]+|hast-util-[^\\/]+|unist-util-[^\\/]+|micromark[^\\/]*|vfile[^\\/]*)[\\/]/

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (REACT_VENDOR.test(id)) return 'vendor-react'
          if (MARKDOWN_VENDOR.test(id)) return 'vendor-markdown'
          return undefined
        },
      },
    },
  },
  server: {
    proxy: {
      '/api': process.env.TNEGA_API ?? 'http://127.0.0.1:3080',
    },
  },
})

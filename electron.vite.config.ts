import { resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    // EveryBox's Google registration; the release workflow sets both, other builds have none
    define: {
      __EVERYBOX_GOOGLE_CLIENT_ID__: JSON.stringify(process.env.EVERYBOX_GOOGLE_CLIENT_ID || ''),
      __EVERYBOX_GOOGLE_CLIENT_SECRET__: JSON.stringify(process.env.EVERYBOX_GOOGLE_CLIENT_SECRET || '')
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          'mcp-server': resolve(__dirname, 'src/main/mcp/server.ts'),
          'messages-layout-worker': resolve(__dirname, 'src/main/db/messages-layout-worker.ts'),
          'wal-checkpoint-worker': resolve(__dirname, 'src/main/db/wal-checkpoint-worker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts')
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve(__dirname, 'src/renderer/src'),
        '@shared': resolve(__dirname, 'src/shared')
      }
    },
    plugins: [react(), tailwindcss()]
  }
})

import fs from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'
import { defineConfig, type Plugin, type Rolldown } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
// The package scripts load this config with `--configLoader runner`, whose
// resolver reads the shared package's `#…` imports map; the default `bundle`
// loader hands bare imports to raw Node, which cannot resolve them.
import { resolveServerTarget } from '@yaac/shared/server-api'
import { buildStamp } from '@yaac/shared/build-info'

interface OutgoingLike { setHeader(name: string, value: string): void }
interface IncomingLike { headers: Record<string, string | string[] | undefined> }
interface ProxyLike { on(event: string, listener: (out: OutgoingLike, req: IncomingLike) => void): void }

/**
 * The dev server proxies API and WebSocket traffic to the selected server in
 * `server.json` (docs/server-selection.md), or to `YAAC_SERVER_URL`. It never
 * uses the lock file's port: under k8s that is the pod's port, not a host
 * one. With no server selected it refuses to start.
 */
async function serverProxy() {
  const target = (await resolveServerTarget()).baseUrl
  // `changeOrigin` rewrites Host to the server's, and Origin must match it
  // because the server only admits same-origin requests (`isAllowedOrigin`).
  // Only this dev page's own Origin is rewritten; any other Origin passes
  // through unchanged and is refused, as it would be without the proxy.
  const sameOrigin = {
    target,
    changeOrigin: true,
    configure: (proxy: ProxyLike) => {
      for (const event of ['proxyReq', 'proxyReqWs']) {
        proxy.on(event, (out, req) => {
          if (req.headers.origin === `http://${String(req.headers.host)}`) out.setHeader('origin', target)
        })
      }
    },
  }
  return { '/api': { ...sameOrigin, ws: true } }
}

/** Write a `.br` beside every script and stylesheet, which the server sends
 *  to a request that accepts one (`registerStaticRoutes`). */
function precompress(): Plugin {
  return {
    name: 'precompress',
    apply: 'build',
    async writeBundle({ dir = '' }, bundle) {
      await Promise.all(Object.keys(bundle).filter((name) => /\.(js|css)$/.test(name)).map(async (name) => {
        const file = path.join(dir, name)
        const source = await fs.readFile(file)
        await fs.writeFile(`${file}.br`, await promisify(brotliCompress)(source, {
          params: { [constants.BROTLI_PARAM_SIZE_HINT]: source.length },
        }))
      }))
    },
  }
}

/** Name the chunks the first view does not load in index.html, for
 *  `src/lib/later.tsx` to fetch. The component catalog is left out: nothing
 *  loads it but `?catalog`. */
function laterFiles(): Plugin {
  return {
    name: 'later-files',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(_html, { bundle = {}, chunk: entry }) {
        const chunkOf = (name: string): Rolldown.OutputChunk | undefined => {
          const file = bundle[name]
          return file?.type === 'chunk' ? file : undefined
        }
        const imported = (from: string[], known = new Set<string>()): Set<string> => {
          const files = new Set(from)
          for (const name of files) {
            if (known.has(name)) files.delete(name)
            else chunkOf(name)?.imports.forEach((i) => files.add(i))
          }
          return files
        }
        const first = imported(entry ? [entry.fileName] : [])
        const later = [...first].flatMap((name) => chunkOf(name)?.dynamicImports ?? [])
          .filter((name) => !chunkOf(name)?.facadeModuleId?.includes('/catalog/'))
        const content = [...imported(later, first)].map((name) => `/${name}`).join(' ')
        return [{ tag: 'meta', attrs: { name: 'later-files', content }, injectTo: 'head' }]
      },
    },
  }
}

const stamp = buildStamp(path.resolve(import.meta.dirname, '../..'))

export default defineConfig(async ({ command }) => ({
  root: 'src',
  plugins: [react(), tailwindcss(), precompress(), laterFiles()],
  // What this webapp build is, for feedback reports (docs/feedback.md).
  define: {
    'import.meta.env.YAAC_VERSION': JSON.stringify(stamp.version),
    'import.meta.env.YAAC_GIT_COMMIT': JSON.stringify(stamp.gitCommit),
  },
  server: {
    port: 1420,
    strictPort: true,
    ...(command === 'serve' ? { proxy: await serverProxy() } : {}),
  },
  build: {
    // The root build copies this into dist/frontend. Building straight into
    // the root dist/ would let tsup's clean:true delete the webapp.
    outDir: path.resolve(import.meta.dirname, 'dist'),
    emptyOutDir: true,
    rolldownOptions: {
      output: {
        // Dependencies apart from the app, whose build stamp renames its
        // chunk with every release: theirs stay cached across an upgrade.
        // Those only later chunks use (CodeMirror, and zod for the settings
        // dialog) sit in a second chunk (docs/first-load.md "The bundle"). A
        // group takes what its modules import too, so the one with React
        // must be filled first.
        codeSplitting: {
          groups: [
            { name: 'vendor', test: /node_modules\/(?!\.pnpm|zod|@codemirror|@lezer|@marijn|@uiw|codemirror|crelt|style-mod|w3c-keyname)/, priority: 1 },
            { name: 'vendor-later', test: /node_modules/ },
          ],
        },
      },
    },
  },
}))

// Bundles the check sidecar server (S3b) into dist/server.mjs.
// secret-boundary.ts (secret store, settings, provider SDKs) is replaced by a
// stub: the sidecar has no secret store and always passes its own redact
// function to runGoalCheck; any call into the stub throws (fail loud).
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import * as path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))
const stub = path.join(here, 'secret-boundary.stub.ts')

await build({
  entryPoints: [path.join(here, 'entry.ts')],
  outfile: path.join(here, 'dist/server.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  logLevel: 'info',
  plugins: [{
    name: 'stub-secret-boundary',
    setup(b) {
      b.onResolve({ filter: /\/secret-boundary\.js$/ }, () => ({ path: stub }))
    },
  }],
})

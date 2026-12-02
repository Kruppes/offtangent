// Entry of the goal-mode check sidecar (S3b). Bundled by build.sh into dist/server.mjs.
import { goalSidecarMain } from '../../packages/core/src/goal-sidecar-server.js'

goalSidecarMain().catch((e: unknown) => {
  process.stderr.write(`goal sidecar failed to start: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exit(1)
})

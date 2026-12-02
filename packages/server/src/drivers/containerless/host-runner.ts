import { WorkspaceExecError } from '#drivers/contract'
import { runHere, type RunnerMessage, type RunnerReply, type RunnerRequest } from './host'

/**
 * The host runner: a process the containerless server keeps beside it to
 * start host commands in its place (`runHost`). It is small, so the fork
 * that starts a command is quick here, and it happens off the server's
 * event loop. It says when it is up, then takes requests over its IPC
 * channel, runs each as the server itself would, and answers with how it
 * settled. It exits with the server.
 */

/** Commands running that the server may abandon. */
const abortable = new Map<number, AbortController>()

function settled(id: number, err: unknown): RunnerReply {
  if (err instanceof WorkspaceExecError) {
    return { id, exited: { message: err.message, code: err.code, stdout: err.stdout, stderr: err.stderr } }
  }
  if (err instanceof DOMException && err.name === 'AbortError') return { id, abandoned: err.message }
  const code = (err as NodeJS.ErrnoException).code
  return { id, failed: { message: err instanceof Error ? err.message : String(err), ...(code !== undefined ? { code } : {}) } }
}

process.on('message', (request: RunnerRequest) => {
  if ('abort' in request) {
    abortable.get(request.id)?.abort()
    return
  }
  const { id, argv, opts } = request
  const controller = request.abortable ? new AbortController() : undefined
  if (controller) abortable.set(id, controller)
  void runHere(argv, { ...opts, ...(controller ? { signal: controller.signal } : {}) })
    .then((result): RunnerReply => ({ id, result }), (err: unknown) => settled(id, err))
    .then((reply) => {
      abortable.delete(id)
      // The server may have exited meanwhile, closing the channel.
      if (process.connected) process.send?.(reply)
    })
})

process.on('disconnect', () => process.exit(0))

process.send?.({ ready: true } satisfies RunnerMessage)

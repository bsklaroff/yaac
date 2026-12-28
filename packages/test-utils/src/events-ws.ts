/**
 * Test client for the server's `/events` WebSocket, the snapshot stream the
 * webapp renders from.
 */
import WebSocket from 'ws'
import type { ServerSnapshot } from '@yaac/shared/types'

interface SnapshotWatch {
  ws: WebSocket
  opened: Promise<void>
  latest: () => ServerSnapshot | null
  /** Every snapshot received, oldest first. */
  all: ServerSnapshot[]
}

/** Collect every `snapshot` frame off a persistent WS. */
export function collectSnapshots(port: number): SnapshotWatch {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events`)
  const all: ServerSnapshot[] = []
  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
    const parsed = JSON.parse(buf.toString('utf8')) as { type: string; data: ServerSnapshot }
    if (parsed.type === 'snapshot') all.push(parsed.data)
  })
  const opened = new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })
  return { ws, opened, latest: () => all.at(-1) ?? null, all }
}

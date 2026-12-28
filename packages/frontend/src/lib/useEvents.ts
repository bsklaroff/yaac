import { useEffect, useState } from 'react'
import type { ServerEvent } from '@yaac/shared/types'
import { markBoot } from '#lib/bootMarks'
import { takeEarly } from '#lib/early'
import { reconnectingSocket } from '#lib/reconnect'
import { useUiStore } from '#lib/store'

/** How long a stream may take to go live before it is dialled again. */
export const REDIAL_MS = 15_000

/**
 * Subscribe to the server's `/events` WebSocket and hand each `snapshot`
 * frame to the store (`receiveSnapshot`). See `reconnectingSocket` for the
 * reconnect policy; a new `attempt` dials again at once.
 *
 * A server that is still finding its workspaces says so (`settling`), and
 * its frames are dropped, since they would show some of them missing. So
 * `connected` means the store follows the server, not that a socket is up.
 *
 * A socket whose server or network vanished stays open and says nothing, as
 * does one to a server with nothing new to say. A fresh dial tells them
 * apart, so the stream is dialled again every so often until it is live,
 * each time after a longer wait, for a link slow enough to need it.
 */
export function useEvents(enabled: boolean, attempt = 0): { connected: boolean; settling: boolean } {
  const [stream, setStream] = useState<'down' | 'settling' | 'live'>('down')
  const [redials, setRedials] = useState(0)
  const live = stream === 'live'

  useEffect(() => {
    if (!enabled || live) return
    const timer = setTimeout(() => setRedials((n) => n + 1), REDIAL_MS * Math.min(redials + 1, 4))
    return () => clearTimeout(timer)
  }, [enabled, live, attempt, redials])

  useEffect(() => {
    if (!enabled) return
    const sock = reconnectingSocket(() => '/api/events', {
      message: (data) => {
        const { data: snapshot } = JSON.parse(data as string) as ServerEvent
        setStream(snapshot.settling ? 'settling' : 'live')
        if (!snapshot.settling) {
          markBoot('snapshot')
          useUiStore.getState().receiveSnapshot(snapshot)
        }
        return true
      },
      close: () => setStream('down'),
    }, takeEarly('events'))
    return () => {
      sock.close()
      setStream('down')
    }
  }, [enabled, attempt, redials])

  return { connected: live, settling: stream === 'settling' }
}

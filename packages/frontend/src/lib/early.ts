/**
 * What index.html's inline script asked the server for while this bundle
 * was still downloading (docs/first-load.md): `GET /whoami`, and the
 * `/events` socket with the frames it has had. Each is taken once.
 */
export interface EarlySocket {
  socket: WebSocket
  frames: unknown[]
}

interface Early {
  whoami?: Promise<Response>
  events?: EarlySocket
}

export function takeEarly<K extends keyof Early>(what: K): Early[K] {
  const early = (window as unknown as { yaacEarly?: Early }).yaacEarly
  const taken = early?.[what]
  if (early) delete early[what]
  return taken
}

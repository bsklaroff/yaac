import { useEffect, useState, type ComponentType, type JSX } from 'react'

/**
 * Code the first view does not need, in chunks of its own
 * (docs/first-load.md "The bundle"): `loadLater` fetches all of it once the
 * page is up, so using any of it later waits on nothing.
 *
 * A browser may remember a failed `import()` for the life of the page, so
 * the chunks are first fetched as plain files, which can be tried again. The
 * import then finds them in the HTTP cache. index.html names the files
 * (`laterFiles` in vite.config.ts); the dev server's page names none.
 */

let download: Promise<unknown> | undefined

function downloadFiles(): Promise<unknown> {
  const files = document.querySelector<HTMLMetaElement>('meta[name="later-files"]')?.content.split(' ') ?? []
  download ??= Promise.all(files.map(async (file) => {
    const res = await fetch(file)
    if (!res.ok) throw new Error(`${file} answered HTTP ${String(res.status)}`)
    await res.arrayBuffer()
  })).catch((err: unknown) => {
    download = undefined
    throw err
  })
  return download
}

export interface LaterPart<T> {
  load: () => Promise<void>
  /** Undefined until it has loaded. */
  loaded: () => T | undefined
}

const parts: Array<LaterPart<unknown>> = []

/** Fetch every part registered. One that fails is tried again when used. */
export async function loadLater(): Promise<void> {
  await Promise.all(parts.map((part) => part.load().catch(() => {})))
}

/** Register a module that is not a component; `useLater` reads it. */
export function laterModule<T>(load: () => Promise<T>): LaterPart<T> {
  let module: T | undefined
  const part = {
    load: async () => {
      await downloadFiles()
      module = await load()
    },
    loaded: () => module,
  }
  parts.push(part)
  return part
}

/** How long after a failure a part in use is tried again. */
export const LATER_RETRY_MS = 5_000

/** A part's module, once it has loaded, and whether the last try failed. It
 *  is tried until it loads. */
export function useLater<T>(part: LaterPart<T>): { module: T | undefined; failed: boolean } {
  const [{ tries, failed }, setState] = useState({ tries: 0, failed: false })
  const module = part.loaded()
  const missing = module === undefined
  useEffect(() => {
    if (!missing) return
    let used = true
    let timer: ReturnType<typeof setTimeout> | undefined
    part.load().then(
      () => { if (used) setState({ tries: 0, failed: false }) },
      () => {
        if (!used) return
        setState((s) => ({ ...s, failed: true }))
        timer = setTimeout(() => setState((s) => ({ ...s, tries: s.tries + 1 })), LATER_RETRY_MS)
      },
    )
    return () => {
      used = false
      clearTimeout(timer)
    }
  }, [part, missing, tries])
  return { module, failed: missing && failed }
}

/** A component from a later chunk. It draws nothing while its chunk loads,
 *  and `Failed` while it cannot. */
export function later<P extends object>(
  load: () => Promise<ComponentType<P>>,
  Failed: ComponentType,
): (props: P) => JSX.Element {
  const part = laterModule(load)
  return function Later(props) {
    const { module: Part, failed } = useLater(part)
    return Part ? <Part {...props} /> : failed ? <Failed /> : <></>
  }
}

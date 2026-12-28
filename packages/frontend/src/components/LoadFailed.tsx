import type { JSX } from 'react'
import { YButton } from '#ui'

/** Said in place of a part of the page (`later`) that did not load. A server
 *  upgraded since the page loaded no longer has the page's files, which only
 *  a reload helps. */
export function LoadFailed(): JSX.Element {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-base text-muted">
      This part of the page did not load. Trying again…
      <YButton onClick={() => window.location.reload()}>Reload</YButton>
    </div>
  )
}

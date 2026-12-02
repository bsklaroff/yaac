import React from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import '@fontsource-variable/geist'
import '@fontsource-variable/geist-mono'
import App from './App'
import { CatalogPage } from '#catalog/CatalogPage'
import { ErrorBoundary } from '#components/ErrorBoundary'
import './index.css'

// Queries are refreshed by explicit invalidation after the writes that
// change them, so React Query never refetches on its own.
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: Infinity,
      gcTime: Infinity,
      refetchOnWindowFocus: false,
      retry: false,
    },
  },
})

/*
 * React listens at its root, and at every portal's, for each event it
 * supports. While anything in a document listens for `animationiteration`,
 * Chromium brings every CSS animation back to the main thread each time it
 * loops, even one its compositor runs, so a page of spinners and working
 * marks never leaves the main thread alone. Nothing here handles the event
 * (lint refuses an `onAnimationIteration` prop), so its listeners are not
 * added.
 */
// eslint-disable-next-line @typescript-eslint/unbound-method -- called below with the target as `this`
const addEventListener = EventTarget.prototype.addEventListener
EventTarget.prototype.addEventListener = function (this: EventTarget, type: string, ...rest: [EventListenerOrEventListenerObject | null, (AddEventListenerOptions | boolean)?]): void {
  if (type !== 'animationiteration') addEventListener.call(this, type, ...rest)
}

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary>
        {/* `?catalog` shows the component catalog instead of the app. */}
        {new URLSearchParams(window.location.search).has('catalog') ? <CatalogPage /> : <App />}
      </ErrorBoundary>
    </QueryClientProvider>
  </React.StrictMode>,
)

import type { JSX } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen } from '@testing-library/react'
import { later, LATER_RETRY_MS, loadLater } from '#lib/later'
import { mockFetch } from './harness'

const Part = ({ name }: { name: string }): JSX.Element => <p>{`hello ${name}`}</p>
const Failed = (): JSX.Element => <p>could not load</p>
const pass = (ms: number): Promise<void> => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => {
  vi.useRealTimers()
  document.head.innerHTML = ''
})

describe('later', () => {
  it('draws at once after loadLater, which one failed chunk does not stop', async () => {
    later(() => Promise.reject(new Error('offline')), Failed)
    const Later = later(() => Promise.resolve(Part), Failed)
    await loadLater()
    render(<Later name="ada" />)
    expect(screen.getByText('hello ada')).toBeTruthy()
  })

  it('fetches its chunk on first use, drawing nothing until it comes', async () => {
    let arrive!: (part: typeof Part) => void
    const load = vi.fn(() => new Promise<typeof Part>((resolve) => { arrive = resolve }))
    const Later = later(load, Failed)
    expect(load).not.toHaveBeenCalled()
    const { container } = render(<Later name="ada" />)
    await pass(0)
    expect(container.textContent).toBe('')
    arrive(Part)
    await pass(0)
    expect(screen.getByText('hello ada')).toBeTruthy()
  })

  it('imports nothing until its files have downloaded, and tries those again until they do', async () => {
    const meta = document.createElement('meta')
    meta.name = 'later-files'
    meta.content = '/assets/a.js /assets/b.js'
    document.head.append(meta)
    // The module downloads the files once, and the cases above did.
    vi.resetModules()
    // eslint-disable-next-line no-restricted-syntax -- a fresh copy, past the static import
    const fresh = await import('#lib/later')
    const server = mockFetch({
      'GET /assets/a.js': () => new Response('a'),
      'GET /assets/b.js': () => new Response(null, { status: 404 }),
    })
    // A browser may remember a failed import, so none may be attempted yet.
    const load = vi.fn(() => Promise.resolve(Part))
    const Later = fresh.later(load, Failed)
    await fresh.loadLater()
    render(<Later name="ada" />)
    await pass(0)
    expect(screen.getByText('could not load')).toBeTruthy()
    expect(load).not.toHaveBeenCalled()

    server.route('GET /assets/b.js', () => new Response('b'))
    await pass(LATER_RETRY_MS)
    expect(screen.getByText('hello ada')).toBeTruthy()
    expect(load).toHaveBeenCalledTimes(1)
  })
})

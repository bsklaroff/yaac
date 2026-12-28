import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { useUiStore } from '#lib/store'
import { useEagerCount } from '#lib/useKeptPanes'

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { vi.useRealTimers() })

const settle = (): void => act(() => useUiStore.getState().paneSettled())
const pass = (ms: number): void => act(() => { vi.advanceTimersByTime(ms) })

describe('useEagerCount', () => {
  it('adds one background workspace per settled pane, up to the limit', () => {
    const { result } = renderHook(() => useEagerCount(2))
    expect(result.current).toBe(0)
    settle()
    expect(result.current).toBe(1)
    settle()
    settle()
    pass(60_000)
    expect(result.current).toBe(2)
  })

  it('moves on from a pane that never settles', () => {
    const { result } = renderHook(() => useEagerCount(3))
    pass(1_999)
    expect(result.current).toBe(0)
    pass(1)
    expect(result.current).toBe(1)
    pass(2_000)
    expect(result.current).toBe(2)
  })
})

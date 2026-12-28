import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect } from 'vitest'
import { backgroundColorFor, FRAME, frameColor, parseTheme } from '#theme-bg'

const tokens = fs.readFileSync(path.resolve(import.meta.dirname, '../../frontend/src/styles/tokens.css'), 'utf8')

describe('frameColor', () => {
  it.each([['shell', '--bg-shell'], ['surface', '--bg-surface'], ['line', '--line']] as const)(
    'draws %s as the webapp does (%s)',
    (name, token) => {
      expect(tokens).toContain(`${token}: ${frameColor(name)};`)
    },
  )
})

describe('backgroundColorFor', () => {
  it('is the shell color of each theme', () => {
    expect([backgroundColorFor(false), backgroundColorFor(true)]).toEqual(FRAME.shell)
  })
})

describe('parseTheme', () => {
  it('takes the three themes and nothing else', () => {
    expect(['system', 'light', 'dark'].map(parseTheme)).toEqual(['system', 'light', 'dark'])
    expect([null, undefined, '', 'sepia', 'dark\n', 1].map(parseTheme)).toEqual([null, null, null, null, null, null])
  })
})

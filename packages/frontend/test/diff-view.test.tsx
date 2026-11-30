import { describe, it, expect } from 'vitest'
import { render } from '@testing-library/react'
import { DiffView } from '#components/DiffView'
import { diffTextPair } from '#lib/diff'

describe('DiffView', () => {
  it('tints the changed words of a replaced line, with a find match drawn over them', () => {
    const lines = diffTextPair('as the management socket here\n', 'as the management API here\n')
    // A find for "the management API" on the added line (index 1).
    const find = { from: 3, to: 21 }
    const { container } = render(
      <DiffView lines={lines} language={null} marks={new Map([[1, [find]]])} current={find} />,
    )
    /** A row's drawn pieces of text, with their classes. */
    const pieces = (row: number): Array<[string, string]> =>
      [...container.querySelectorAll('.diff-hl > div')[row].querySelectorAll('span:last-child span')]
        .filter((s) => s.children.length === 0)
        .map((s) => [s.textContent ?? '', s.className])
    expect(pieces(0)).toEqual([
      ['as the management ', ''],
      ['socket', 'bg-[rgb(248_81_73/0.4)]'],
      [' here', ''],
    ])
    // "API" is both a changed word and inside the current match: the match's
    // tint wins, and one outline goes around the whole match.
    expect(pieces(1)).toEqual([
      ['as ', ''],
      ['the management ', 'bg-[rgb(210_153_34/0.55)]'],
      ['API', 'bg-[rgb(210_153_34/0.55)]'],
      [' here', ''],
    ])
    const outlined = container.querySelectorAll('[data-find-current]')
    expect([...outlined].map((e) => [e.textContent, e.className])).toEqual([
      ['the management API', 'outline outline-1 outline-[rgb(210_153_34)]'],
    ])
  })
})

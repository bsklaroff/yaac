import { describe, expect, it } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { Markdown, markdownBlocks } from '#components/Markdown'

/** What a text renders as, without the newlines react-markdown puts between
 *  blocks, which a text rendered in parts has none of. */
function rendered(text: string, streaming: boolean): string {
  const { container } = render(<Markdown streaming={streaming}>{text}</Markdown>)
  const html = container.innerHTML.replace(/>\n</g, '><')
  cleanup()
  return html
}

const REPLY = [
  'Here is the plan, with `inline code` and a [link](https://example.com).',
  '',
  '## Steps',
  '',
  '1. First, a loose list item',
  '',
  '   with a second paragraph.',
  '',
  '2. Second item',
  '   - nested point',
  '',
  '   ```sh',
  '   pnpm build',
  '',
  '   pnpm test',
  '   ```',
  '',
  'A paragraph that ends the list.',
  '',
  '```ts',
  'const a = 1',
  '',
  '# not a heading',
  '- not a list',
  '```',
  '',
  '> a quote',
  '',
  '> another quote',
  '',
  '    indented code',
  '',
  '    more of it',
  '',
  '| a | b |',
  '|---|---|',
  '| 1 | 2 |',
  '',
  '---',
  '',
  '* * *',
  '',
  '~~~',
  'tildes ``` inside',
  '~~~',
  '',
  '**Done.** Last line',
].join('\n')

describe('markdownBlocks', () => {
  it('cuts a text into parts that render as the whole does, however much of it has arrived', () => {
    expect(markdownBlocks(REPLY).length).toBeGreaterThan(5)
    expect(markdownBlocks(REPLY).join('')).toBe(REPLY)
    // As a stream delivers it: cut at every line end and inside every line.
    const ends = new Set([REPLY.length])
    for (let end = 1; end <= REPLY.length; end++) if (end % 5 === 0 || REPLY[end - 1] === '\n') ends.add(end)
    for (const end of ends) {
      const prefix = REPLY.slice(0, end)
      expect(rendered(prefix, true), `after ${JSON.stringify(prefix.slice(-40))}`).toBe(rendered(prefix, false))
    }
  })

  it('never cuts inside a fence, a list or a quote', () => {
    expect(markdownBlocks('```\na\n\nb\n```')).toHaveLength(1)
    // Nor in a text with CRLF line ends, whose fence lines end in `\r`.
    const crlf = 'Before\r\n\r\n```\r\na\r\n\r\nb\r\n```\r\n\r\nAfter'
    expect(markdownBlocks(crlf)).toEqual(['Before\r\n\r\n', '```\r\na\r\n\r\nb\r\n```\r\n\r\n', 'After'])
    expect(rendered(crlf, true)).toBe(rendered(crlf, false))
    expect(markdownBlocks('- a\n\n- b\n\n  c')).toHaveLength(1)
    expect(markdownBlocks('> a\n\n> b')).toHaveLength(1)
    expect(markdownBlocks('a\n\nb')).toEqual(['a\n\n', 'b'])
  })

  it('leaves whole a text whose parts depend on each other', () => {
    const footnote = 'See the note.[^1]\n\nMore text.\n\n[^1]: The note.'
    expect(markdownBlocks(footnote)).toEqual([footnote])
    expect(rendered(footnote, true)).toBe(rendered(footnote, false))
    const reference = 'A [link][ref].\n\nMore text.\n\n[ref]: https://example.com'
    expect(markdownBlocks(reference)).toEqual([reference])
    const comment = 'Before\n\n<!-- a comment\n\nstill the comment -->\n\nAfter'
    expect(markdownBlocks(comment)).toEqual([comment])
    // A definition inside a quote or a list item reaches the whole text too.
    for (const nested of ['See [a].\n\nMore.\n\n> [a]: https://example.com', 'Note[^1].\n\nMore.\n\n- [^1]: the note']) {
      expect(markdownBlocks(nested)).toEqual([nested])
      expect(rendered(nested, true)).toBe(rendered(nested, false))
    }
  })
})

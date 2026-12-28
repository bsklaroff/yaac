import { useMemo, type JSX, type ReactNode } from 'react'
import clsx from 'clsx'
import type { CodeLine } from '#lib/code'
import type { DiffLine, TextRange } from '#lib/diff'
import type { HighlightLanguage } from '#lib/highlight'
import type { HighlightSegment } from '#lib/highlighter'
import { useCodeTools } from '#lib/useCodeTools'

/** A find match's span in a line's text. */
export interface FindMark {
  from: number
  to: number
}

/** The find highlight colors, the editor's (`ui/CodeEditor`). */
const MARK = 'bg-[rgb(210_153_34/0.3)]'
const CURRENT_MARK = 'bg-[rgb(210_153_34/0.55)]'
/** Drawn once around the whole current match, which may span pieces. */
const CURRENT_OUTLINE = 'outline outline-1 outline-[rgb(210_153_34)]'

/** The changed words of a paired line: its row's tint, deeper. */
const WORD_DEL = 'bg-[rgb(248_81_73/0.4)]'
const WORD_ADD = 'bg-[rgb(63_185_80/0.4)]'

/** A span of a line's text drawn with its own class: a changed word or a
 *  find match. */
interface Overlay {
  from: number
  to: number
  className: string
  /** The current find match, which carries `data-find-current` for
   *  scrolling to. */
  current?: boolean
}

/** A line's text, as its highlighted segments when there are any. */
function spans(segments: HighlightSegment[] | null, text: string): ReactNode {
  return segments ? segments.map((seg, i) => <span key={i} className={seg.className}>{seg.text}</span>) : text
}

/** A line's segments, cut where the overlays start and end, each piece
 *  drawn with the last overlay covering it, so a find match listed after
 *  the changed words shows over them. The current match's pieces sit in
 *  one span that carries its outline and `data-find-current`. */
function overlaid(segments: HighlightSegment[], overlays: Overlay[]): ReactNode[] {
  const pieces: Array<{ text: string; className: string; current: boolean }> = []
  let pos = 0
  for (const seg of segments) {
    const end = pos + seg.text.length
    const cuts = [...new Set([pos, end, ...overlays.flatMap((o) => [o.from, o.to]).filter((c) => c > pos && c < end)])]
      .sort((a, b) => a - b)
    for (let k = 0; k + 1 < cuts.length; k++) {
      const top = overlays.filter((o) => o.from <= cuts[k] && cuts[k + 1] <= o.to).pop()
      pieces.push({
        text: seg.text.slice(cuts[k] - pos, cuts[k + 1] - pos),
        className: clsx(seg.className, top?.className),
        current: top?.current === true,
      })
    }
    pos = end
  }
  const out: ReactNode[] = []
  for (let i = 0; i < pieces.length;) {
    if (!pieces[i].current) {
      out.push(<span key={i} className={pieces[i].className}>{pieces[i].text}</span>)
      i++
      continue
    }
    let j = i
    while (j < pieces.length && pieces[j].current) j++
    out.push(
      <span key={i} data-find-current className={CURRENT_OUTLINE}>
        {pieces.slice(i, j).map((p, k) => <span key={k} className={p.className}>{p.text}</span>)}
      </span>,
    )
    i = j
  }
  return out
}

/**
 * Diff lines with +/− markers, tinted rows and syntax highlighting, long
 * lines wrapped to the pane's width. A removed line and the added line
 * that replaces it also tint the words that changed (`wordChanges`). Used
 * by the Changes pane (git diffs) and the chat pane (agent edits). Line
 * numbers are optional because an agent's edit fragment has no file line
 * numbers.
 */
export function DiffView({
  lines,
  language,
  showLineNumbers = true,
  marks,
  current,
  words: given,
}: {
  lines: DiffLine[]
  language: HighlightLanguage | null
  showLineNumbers?: boolean
  /** Find matches, by index into `lines`. */
  marks?: ReadonlyMap<number, FindMark[]>
  /** The current find match, one of `marks`. */
  current?: FindMark
  /** The changed words, by index into `lines`, when `lines` is a slice of a
   *  larger diff (see `wordChanges`). Without it they are found here. */
  words?: ReadonlyMap<number, TextRange[]>
}): JSX.Element {
  // `diff-hl` below scopes the tok-* colors (index.css).
  const tools = useCodeTools()
  const highlighted = useMemo(
    () => (language && tools ? lines.map((line) => (line.kind === 'hunk' ? null : tools.highlightLine(line.text, language))) : null),
    [tools, lines, language],
  )
  const words = useMemo(() => given ?? tools?.wordChanges(lines), [tools, given, lines])
  return (
    <div className="diff-hl font-mono text-sm leading-[1.5]">
      {lines.map((line, idx) => {
        if (line.kind === 'hunk') {
          return (
            <div key={idx} className="whitespace-pre-wrap break-words bg-selected px-2 text-subtle">
              {line.text}
            </div>
          )
        }
        const num = line.kind === 'del' ? line.oldNo : line.newNo
        const segments = highlighted?.[idx] ?? null
        const overlays: Overlay[] = [
          ...(words?.get(idx) ?? []).map((r) => ({ ...r, className: line.kind === 'add' ? WORD_ADD : WORD_DEL })),
          ...(marks?.get(idx) ?? []).map((m) => ({ ...m, className: m === current ? CURRENT_MARK : MARK, current: m === current })),
        ]
        return (
          <div
            key={idx}
            className={clsx(
              'flex whitespace-pre-wrap',
              line.kind === 'add' && 'bg-[rgb(63_185_80/0.14)]',
              line.kind === 'del' && 'bg-[rgb(248_81_73/0.14)]',
            )}
          >
            {showLineNumbers && (
              <span className="w-10 shrink-0 select-none px-1 text-right text-subtle/70">{num ?? ''}</span>
            )}
            <span className={clsx(
              'w-3 shrink-0 select-none text-center',
              line.kind === 'add' && 'text-success',
              line.kind === 'del' && 'text-danger',
              line.kind === 'context' && 'text-transparent',
            )}>
              {line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}
            </span>
            <span className="min-w-0 break-words pr-3 text-text">
              {overlays.length > 0
                ? overlaid(segments ?? [{ text: line.text, className: '' }], overlays)
                : spans(segments, line.text)}
            </span>
          </div>
        )
      })}
    </div>
  )
}

/**
 * Syntax-highlighted source lines; the plain-code counterpart to `DiffView`.
 * The `diff-hl` class scopes the `tok-*` colors (index.css). Highlighting is
 * per line, so constructs spanning lines (block comments) are not recognized.
 */
export function CodeView({
  lines,
  language,
  className,
}: {
  lines: CodeLine[]
  language: HighlightLanguage | null
  className?: string
}): JSX.Element {
  const tools = useCodeTools()
  const highlighted = useMemo(
    () => (language && tools ? lines.map((line) => tools.highlightLine(line.text, language)) : null),
    [tools, lines, language],
  )
  // Show the gutter for the whole block if any line is numbered.
  const numbered = lines.some((line) => line.no !== undefined)
  return (
    <div className={clsx('diff-hl min-w-full font-mono text-sm leading-[1.5] text-text', className)}>
      {lines.map((line, idx) => (
        <div key={idx} className="flex whitespace-pre">
          {numbered && (
            <span className="w-10 shrink-0 select-none px-1 text-right text-subtle/70">{line.no ?? ''}</span>
          )}
          <span className="pr-3">
            {spans(highlighted?.[idx] ?? null, line.text)}
            {/* A blank line still has a line's height. */}
            {line.text === '' && ' '}
          </span>
        </div>
      ))}
    </div>
  )
}

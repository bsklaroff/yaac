import { useEffect, useMemo, useRef, useState, type ComponentProps, type JSX, type KeyboardEvent, type ReactNode, type RefObject } from 'react'
import clsx from 'clsx'
import type { Matches, QuerySpec } from '#lib/matchCount'
import { CloseIcon, MatchCaseIcon, NextMatchIcon, PrevMatchIcon, RegexIcon, SearchIcon, WholeWordIcon } from '#lib/icons'
import { FIELD_BOX, YButton, YInput, YTip, YTooltip, YTooltipProvider } from '#ui'

/*
 * The find bar a pane draws over its own content, and the query field it
 * shares with the editor's panel (FindPanel). Nothing here imports
 * CodeMirror, which loads after the first view (docs/first-load.md).
 */

/** A pane find bar's state; see `useFindQuery`. */
export interface FindQuery {
  isOpen: boolean
  open: () => void
  close: () => void
  spec: QuerySpec
  /** The query is non-empty and parses. */
  valid: boolean
  commit: (fields: Partial<QuerySpec>) => void
  /** Set by every query change: the pane moves to the first match once the
   *  new count lands, and clears it. */
  jump: RefObject<boolean>
  /** Bumped by each `open`, to refocus the query field. */
  focusKey: number
}

/** Whether a regex parses under the flags the count runs it with. */
function parses(source: string): boolean {
  try {
    new RegExp(source, 'gmu')
    return true
  } catch {
    return false
  }
}

const NO_QUERY: QuerySpec = { search: '', caseSensitive: false, literal: false, regexp: false, wholeWord: false }

/**
 * The state of a find bar over a pane's content (the Changes pane's diffs, a
 * conversation): whether it is open, and its query, which closing keeps for
 * the next open. The pane does its own counting; `PaneFindBar` draws it.
 */
export function useFindQuery(defaultOpen = false): FindQuery {
  const [isOpen, setOpen] = useState(defaultOpen)
  const [focusKey, setFocusKey] = useState(0)
  const [spec, setSpec] = useState(NO_QUERY)
  const valid = useMemo(() => spec.search !== '' && (!spec.regexp || parses(spec.search)), [spec])
  const jump = useRef(false)
  return {
    isOpen,
    open: () => {
      setOpen(true)
      setFocusKey((n) => n + 1)
    },
    close: () => setOpen(false),
    spec,
    valid,
    commit: (fields) => {
      jump.current = true
      setSpec((cur) => ({ ...cur, ...fields }))
    },
    jump,
    focusKey,
  }
}

/**
 * The bar `useFindQuery` drives, across the top of its pane. Enter and
 * Shift+Enter step; Escape closes without reaching the pane, where it may
 * mean leaving the view. `caseOnly` drops the whole-word and regex toggles,
 * for a search that has only case to offer (a preview's page).
 */
export function PaneFindBar({ find, matches, current, onStep, onClose, caseOnly = false }: {
  find: FindQuery
  matches: Matches
  /** Index of the current match, or -1. */
  current: number
  onStep: (dir: 1 | -1) => void
  onClose: () => void
  caseOnly?: boolean
}): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    inputRef.current?.focus()
    inputRef.current?.select()
  }, [find.focusKey])
  const onKeyDown = (e: KeyboardEvent): void => {
    if (e.key === 'Escape') {
      e.stopPropagation()
      onClose()
    } else if (e.key === 'Enter' && e.target === inputRef.current) {
      e.preventDefault()
      onStep(e.shiftKey ? -1 : 1)
    }
  }
  return (
    <YTooltipProvider>
      <div
        onKeyDown={onKeyDown}
        className="grid shrink-0 grid-cols-[minmax(0,380px)_auto] items-center justify-start gap-x-1 border-b
          border-line bg-surface px-1.5 py-1 font-sans text-sm text-muted"
      >
        <FindControls
          inputRef={inputRef}
          text={find.spec.search}
          onText={(search) => find.commit({ search })}
          query={{ ...find.spec, valid: find.valid }}
          onToggle={find.commit}
          matches={matches}
          current={current + 1}
          onPrev={() => onStep(-1)}
          onNext={() => onStep(1)}
          onClose={onClose}
          caseOnly={caseOnly}
        />
      </div>
    </YTooltipProvider>
  )
}

/** The query flags the find toggles flip. */
type FindFlags = Pick<QuerySpec, 'caseSensitive' | 'wholeWord' | 'regexp'>

/**
 * A find bar's query field (with its count and case / word / regex toggles)
 * followed by previous / next / close, as two siblings so the caller lays
 * them out. Shared by the editor's find panel, the conversation's and the
 * Changes pane's.
 */
export function FindControls({
  inputRef, text, onText, query, onToggle, matches, current, onPrev, onNext, onClose, caseOnly = false,
}: {
  inputRef: RefObject<HTMLInputElement | null>
  text: string
  onText: (text: string) => void
  query: FindFlags & { valid: boolean }
  onToggle: (flags: Partial<FindFlags>) => void
  matches: Matches
  /** 1-based index of the current match; 0 when on none. */
  current: number
  onPrev: () => void
  onNext: () => void
  onClose: () => void
  caseOnly?: boolean
}): JSX.Element {
  const count = matches.froms.length
  const total = `${count}${matches.capped ? '+' : ''}`
  const status = !text ? ''
    : !query.valid ? 'Invalid pattern'
      : matches.slow ? 'Too slow to count'
        : count === 0 ? 'No results'
          : current > 0 ? `${current} of ${total}` : `${total} result${count === 1 ? '' : 's'}`
  const miss = text !== '' && (!query.valid || count === 0)
  return (
    <>
      <Field invalid={miss}>
        <SearchIcon size={12} className="shrink-0 text-subtle" />
        <YInput
          bare
          ref={inputRef}
          {...{ 'main-field': 'true' }}
          value={text}
          onChange={(e) => onText(e.target.value)}
          placeholder="Find"
          aria-label="Find"
          spellCheck={false}
          className="flex-1 py-0.5"
        />
        <span role="status" className={clsx('shrink-0 tabular-nums', miss ? 'text-danger' : 'text-subtle')}>
          {status}
        </span>
        <TipButton
          aria-label="Match case"
          tip={<YTip title="Match case" hint="Only matches with the same capitalization" />}
          icon={MatchCaseIcon}
          aria-pressed={query.caseSensitive}
          onClick={() => onToggle({ caseSensitive: !query.caseSensitive })}
        />
        {!caseOnly && (
          <>
            <TipButton
              aria-label="Whole word"
              tip={<YTip title="Match whole word" hint="Skip matches inside longer words" />}
              icon={WholeWordIcon}
              aria-pressed={query.wholeWord}
              onClick={() => onToggle({ wholeWord: !query.wholeWord })}
            />
            <TipButton
              aria-label="Regular expression"
              tip={<YTip title="Use regular expression" hint="Search for a pattern, like foo.*bar" />}
              icon={RegexIcon}
              aria-pressed={query.regexp}
              onClick={() => onToggle({ regexp: !query.regexp })}
            />
          </>
        )}
      </Field>
      <div className="flex items-center">
        <TipButton
          aria-label="Previous match"
          tip={<YTip title="Previous match" keys="Shift+Enter" />}
          icon={PrevMatchIcon}
          disabled={count === 0}
          onClick={onPrev}
        />
        <TipButton
          aria-label="Next match"
          tip={<YTip title="Next match" keys="Enter" />}
          icon={NextMatchIcon}
          disabled={count === 0}
          onClick={onNext}
        />
        <TipButton aria-label="Close" tip={<YTip title="Close" keys="Escape" />} icon={CloseIcon} onClick={onClose} />
      </div>
    </>
  )
}

/** The find and replace fields: an icon, a bare input and, for find, its
 *  count and toggles, in one sunken box. */
export function Field({ invalid = false, children }: { invalid?: boolean; children: ReactNode }): JSX.Element {
  return (
    <div className={clsx(
      FIELD_BOX, 'flex h-6 min-w-0 items-center gap-1.5 pl-1.5 pr-0.5',
      invalid && 'outline-1 -outline-offset-1 outline-danger/60 focus-within:outline-danger/60!',
    )}>
      {children}
    </div>
  )
}

/** An icon button with a tooltip; with `aria-pressed` it is a toggle,
 *  tinted while on. */
export function TipButton({ tip, ...button }: { tip: ReactNode } & ComponentProps<typeof YButton>): JSX.Element {
  return (
    <YTooltip tip={tip}>
      <YButton variant="ghost" size="sm" {...button} className="aria-pressed:bg-accent-soft aria-pressed:text-accent" />
    </YTooltip>
  )
}

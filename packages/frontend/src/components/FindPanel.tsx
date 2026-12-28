import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import {
  EditorView, runScopeHandlers, type Panel, type StateEffect, type Text, type ViewUpdate,
} from '@uiw/react-codemirror'
import {
  SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, replaceAll, replaceNext, search,
  setSearchQuery,
} from '@codemirror/search'
import { IS_MAC } from '#lib/platform'
import { COUNT_DEBOUNCE_MS, MatchCounter, NO_MATCHES, type Matches } from '#lib/matchCount'
import { ChevronIcon, DropdownIcon, ReplaceAllIcon, ReplaceIcon } from '#lib/icons'
import { Field, FindControls, TipButton } from '#components/PaneFindBar'
import { YInput, YTip, YTooltipProvider } from '#ui'

type QueryFields = Partial<ConstructorParameters<typeof SearchQuery>[0]>

/** Whether two queries find the same thing (the replacement aside). */
const sameSearch = (a: SearchQuery, b: SearchQuery): boolean => a.search === b.search
  && a.caseSensitive === b.caseSensitive && a.wholeWord === b.wholeWord && a.regexp === b.regexp
  && a.literal === b.literal

/**
 * CodeMirror's search panel in the app's style: query with case / word /
 * regex toggles, a "3 of 12" count, previous / next, and a replace row.
 * Typing jumps to the first match after the cursor; Enter and Shift+Enter
 * step; Escape returns to the editor. The panel is its own React root.
 *
 * Match counting runs in a Worker (MatchCounter) so large files never stall
 * the page. A regex reaches the editor only once the worker has counted it
 * within its timeout, because the editor's highlighter runs it on the main
 * thread; a slower one shows "Too slow to count".
 */
class FindPanel implements Panel {
  readonly dom = document.createElement('div')
  readonly top = true
  private readonly root: Root = createRoot(this.dom)
  private readonly counter = new MatchCounter()
  private matches: Matches = NO_MATCHES
  /** The editor's last-seen query, and the bar's, which runs ahead while a
   *  regex awaits its count. */
  private seen: SearchQuery
  private query: SearchQuery
  private debounce: ReturnType<typeof setTimeout> | undefined
  /** Set by typing: select the first match from the cursor once counted. */
  private jump = false

  constructor(private readonly view: EditorView) {
    this.seen = this.query = getSearchQuery(view.state)
    this.recount()
    this.render()
  }

  update(update: ViewUpdate): void {
    const query = getSearchQuery(update.state)
    if (!query.eq(this.seen)) {
      this.seen = this.query = query
      this.recount()
    } else if (update.docChanged) {
      // Keep the old matches in step with the text until the recount lands.
      const map = (pos: number): number => update.changes.mapPos(pos)
      this.matches = { ...this.matches, froms: this.matches.froms.map(map), tos: this.matches.tos.map(map) }
      this.recount()
    } else if (!update.selectionSet) {
      return
    }
    this.render()
  }

  destroy(): void {
    clearTimeout(this.debounce)
    this.counter.dispose()
    // React refuses a synchronous unmount from inside the root's own click
    // handler, so defer it a tick.
    const root = this.root
    queueMicrotask(() => root.unmount())
  }

  /** Set the query from the bar; `jump` moves to its first match from the
   *  cursor once the count has found it. */
  private readonly commit = (fields: QueryFields, jump: boolean): void => {
    const { query } = this
    const next = new SearchQuery({
      search: query.search, caseSensitive: query.caseSensitive, literal: query.literal,
      regexp: query.regexp, wholeWord: query.wholeWord, replace: query.replace, ...fields,
    })
    this.jump = jump
    if (next.regexp && next.valid && !sameSearch(next, this.seen)) {
      this.query = next
      this.recount()
      this.render()
    } else {
      this.view.dispatch({ effects: setSearchQuery.of(next) })
    }
  }

  private recount(): void {
    clearTimeout(this.debounce)
    const { query } = this
    if (!query.valid) {
      this.matches = NO_MATCHES
      return
    }
    this.debounce = setTimeout(() => {
      const doc = this.view.state.doc
      const { search, caseSensitive, literal, regexp, wholeWord } = query
      this.counter.count(
        doc.toString(),
        { search, caseSensitive, literal, regexp, wholeWord },
        (matches) => this.counted(doc, query, matches),
      )
    }, COUNT_DEBOUNCE_MS)
  }

  private counted(doc: Text, query: SearchQuery, matches: Matches): void {
    // Stale count: a recount is on its way.
    if (this.view.state.doc !== doc || query !== this.query) return
    this.matches = matches
    if (matches.slow) {
      this.render()
      return
    }
    const effects: StateEffect<unknown>[] = query.eq(this.seen) ? [] : [setSearchQuery.of(query)]
    this.seen = query
    let at = -1
    if (this.jump && matches.froms.length > 0) {
      // The first match from the cursor, wrapping to the top.
      const { from } = this.view.state.selection.main
      at = Math.max(matches.froms.findIndex((f) => f >= from), 0)
      effects.push(EditorView.scrollIntoView(matches.froms[at], { y: 'center' }))
    }
    this.jump = false
    if (effects.length) {
      this.view.dispatch({
        effects,
        ...at !== -1 && { selection: { anchor: matches.froms[at], head: matches.tos[at] }, userEvent: 'select.search' },
      })
    }
    this.render()
  }

  private render(): void {
    const { main } = this.view.state.selection
    const { froms, tos } = this.matches
    const at = froms.findIndex((from, i) => from === main.from && tos[i] === main.to)
    this.root.render(
      <FindBar view={this.view} query={this.query} matches={this.matches} current={at + 1} commit={this.commit} />,
    )
  }
}

/** The editor extension that swaps in FindPanel (add to an editor's extensions). */
export const findPanel = search({ createPanel: (view) => new FindPanel(view) })

function FindBar({ view, query, matches, current, commit }: {
  view: EditorView
  query: SearchQuery
  matches: Matches
  /** 1-based index of the match the selection sits on; 0 when on none. */
  current: number
  commit: (fields: QueryFields, jump: boolean) => void
}): JSX.Element {
  // Local text so typing never waits on the editor; outside changes
  // (Mod-F over a new selection) still update it.
  const [text, setText] = useState(query.search)
  const [replacement, setReplacement] = useState(query.replace)
  const [replaceOpen, setReplaceOpen] = useState(query.replace !== '')
  useEffect(() => setText(query.search), [query.search])
  useEffect(() => setReplacement(query.replace), [query.replace])

  const findRef = useRef<HTMLInputElement>(null)
  useEffect(() => {
    findRef.current?.focus()
    findRef.current?.select()
  }, [])

  const onKeyDown = (e: KeyboardEvent): void => {
    // Run the editor's search keys (Escape, Mod-G, F3, Mod-F) first and stop
    // what they handle, so Escape does not also close a surrounding dialog.
    if (runScopeHandlers(view, e.nativeEvent, 'search-panel')) {
      e.preventDefault()
      e.stopPropagation()
      return
    }
    if (e.key !== 'Enter') return
    e.preventDefault()
    // No counted matches yet: nothing to step to.
    if (matches.froms.length === 0) return
    if (e.target === findRef.current) (e.shiftKey ? findPrevious : findNext)(view)
    else if (e.metaKey || e.ctrlKey) replaceAll(view)
    else replaceNext(view)
  }

  return (
    // One grid for both rows so the find and replace fields line up.
    <YTooltipProvider>
      <div
        onKeyDown={onKeyDown}
        className="grid grid-cols-[auto_minmax(0,380px)_auto] items-center justify-start gap-x-1 gap-y-1 bg-surface px-1.5 py-1
          font-sans text-sm text-muted"
      >
        <TipButton
          aria-label={replaceOpen ? 'Hide replace' : 'Show replace'}
          tip={replaceOpen ? 'Hide replace' : 'Replace…'}
          icon={replaceOpen ? DropdownIcon : ChevronIcon}
          onClick={() => setReplaceOpen(!replaceOpen)}
        />
        <FindControls
          inputRef={findRef}
          text={text}
          onText={(search) => {
            setText(search)
            commit({ search }, true)
          }}
          query={query}
          onToggle={(fields) => commit(fields, true)}
          matches={matches}
          current={current}
          onPrev={() => findPrevious(view)}
          onNext={() => findNext(view)}
          onClose={() => closeSearchPanel(view)}
        />
        {replaceOpen && (
          <>
            <span />
            <Field>
              <ReplaceIcon size={12} className="shrink-0 text-subtle" />
              <YInput
                bare
                value={replacement}
                onChange={(e) => {
                  setReplacement(e.target.value)
                  commit({ replace: e.target.value }, false)
                }}
                placeholder="Replace"
                aria-label="Replace"
                spellCheck={false}
                className="flex-1 py-0.5"
              />
            </Field>
            <div className="flex items-center">
              <TipButton
                aria-label="Replace"
                tip={<YTip title="Replace" hint="Replace this match and go to the next" keys="Enter" />}
                icon={ReplaceIcon}
                disabled={matches.froms.length === 0}
                onClick={() => replaceNext(view)}
              />
              <TipButton
                aria-label="Replace all"
                tip={<YTip title="Replace all" keys={`${IS_MAC ? '⌘' : 'Ctrl+'}Enter`} />}
                icon={ReplaceAllIcon}
                disabled={matches.froms.length === 0}
                onClick={() => replaceAll(view)}
              />
            </div>
          </>
        )}
      </div>
    </YTooltipProvider>
  )
}

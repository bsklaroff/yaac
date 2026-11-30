import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'
import { act, screen, cleanup, waitFor, fireEvent, within } from '@testing-library/react'
import { WORKTREE_REF, type WorkspaceChanges, type WorkspaceComparison, type WorkspaceFiles as WorkspaceFilesData } from '@yaac/shared/types'
import { WorkspaceFiles } from '#components/WorkspaceFiles'
import { GitStatusBar } from '#components/GitStatus'
import { CHANGES_TARGET, FILES_TARGET, changesTarget, type ChangesRange } from '#lib/files'
import { useWorkspaceChanges } from '#lib/useWorkspaceChanges'
import { QueryClientProvider } from '@tanstack/react-query'
import { IS_MAC } from '#lib/platform'
import { MAX_COUNTED } from '#lib/matchCount'
import { paneViewKey, useUiStore } from '#lib/store'
import {
  mockFetch, renderWithClient, serverError, serverSnapshot, testQueryClient, TEST_REPO_ID, workspaceEntry, type FetchMock,
} from './harness'
import { intersect, intersection, observedElements } from './setup'

/**
 * The Changes pane and the git status summaries' ways into it: the files changed
 * since the diff base, their line counts, diffs and stages, and find across
 * the diffs. The explorer shows the same counts and stages in its tree.
 */

const CHANGES = 'GET /api/workspace/s1/changes'
const VIEW = paneViewKey('s1', FILES_TARGET)
const CHANGES_VIEW = paneViewKey('s1', CHANGES_TARGET)
const BASE = 'The branch changes are compared against'

const LISTING: WorkspaceFilesData = {
  version: 'v1',
  root: '/workspace',
  paths: ['README.md', 'src/app.ts', 'src/new.ts', 'src/same.ts'],
  symlinks: {},
  ignored: [],
  emptyDirs: [],
  conflicted: ['README.md'],
  truncated: false,
}

const PAYLOAD: WorkspaceChanges = {
  base: 'abc1234def',
  work: 'w1',
  baseResolved: true,
  readMs: 0,
  branch: 'main',
  comparison: null,
  files: [
    {
      path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1, binary: false,
      stages: { committed: { additions: 1, deletions: 0 }, modified: { additions: 1, deletions: 1 } },
    },
    {
      path: 'src/new.ts', status: 'added', additions: 2, deletions: 0, binary: false,
      stages: { untracked: { additions: 2, deletions: 0 } },
    },
    {
      path: 'gone.ts', status: 'deleted', additions: 0, deletions: 4, binary: false,
      stages: { committed: { additions: 0, deletions: 4 } },
    },
  ],
  diff: [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,3 @@',
    ' keep',
    '-old',
    '+needle1',
    '+new2',
    'diff --git a/src/new.ts b/src/new.ts',
    '--- /dev/null',
    '+++ b/src/new.ts',
    '@@ -0,0 +1,2 @@',
    '+alpha',
    '+beta',
  ].join('\n'),
  truncated: false,
}

let server: FetchMock


/** The changes route's answer: `payload`, without its diff body under
 *  `diff=0`, plus the listing when asked for one the caller does not
 *  already hold. */
const reply = (payload: WorkspaceChanges) => ({ query }: { query: URLSearchParams }): WorkspaceChanges => {
  const { diff, ...bare } = payload
  const answer = query.get('diff') === '0' ? bare : { ...bare, diff }
  return query.get('listing') && query.get('known') !== LISTING.version ? { ...answer, listing: LISTING } : answer
}

/** Give the workspace one checkout at its root, with this base. */
const checkout = (base: { baseBranch?: string; startCommit?: string }): void => {
  useUiStore.getState().receiveSnapshot(serverSnapshot({
    workspaces: [workspaceEntry({ repos: [{ repoId: TEST_REPO_ID, path: '', ...base }] })],
  }))
}

beforeEach(() => {
  server = mockFetch({
    [CHANGES]: reply(PAYLOAD),
  })
  checkout({ baseBranch: 'main' })
})

afterEach(() => {
  cleanup()
  useUiStore.setState({ paneView: {}, layouts: {}, activeTabs: {}, findPending: null, filesFontSize: 12, snapshot: undefined })
  localStorage.clear()
})

const explorer = <WorkspaceFiles workspaceId="s1" />
const changesPane = <WorkspaceFiles workspaceId="s1" changedOnly />
const renderExplorer = (): void => { renderWithClient(explorer) }
const renderChanges = (): void => { renderWithClient(changesPane) }
/** Every changed file, to open all their diffs. */
const ALL_PATHS = PAYLOAD.files.map((f) => f.path)
/** A file's row, whose title is its path. */
const row = (path: string): HTMLElement => screen.getByTitle(path)

describe('WorkspaceFiles changes', () => {
  // Colors and badges say how a file differs from the diff base; a merge
  // conflict outranks that.
  it('shows each changed file’s line counts and status in the full tree', async () => {
    useUiStore.getState().setPaneView(VIEW, { expanded: ['src'] })
    renderExplorer()
    await waitFor(() => expect(within(row('src/app.ts')).getByText('+2')).toBeTruthy())
    expect(within(row('src/app.ts')).getByText('−1')).toBeTruthy()
    expect(within(row('src/same.ts')).queryByText(/^\+/)).toBeNull()
    // The badge is a letter per stage the file's changes sit in; its name's
    // color is how it differs from the base.
    expect(within(row('src/app.ts')).getByTitle('Committed').textContent).toBe('C')
    expect(within(row('src/app.ts')).getByTitle('Modified').textContent).toBe('M')
    expect(within(row('src/app.ts')).queryByTitle('Staged')).toBeNull()
    expect(within(row('src/app.ts')).getByText('app.ts').className).toContain('text-warning')
    expect(within(row('src/new.ts')).getByTitle('Untracked').textContent).toBe('U')
    expect(within(row('src/new.ts')).getByText('new.ts').className).toContain('text-success')
    expect(within(row('README.md')).getByTitle('Conflicted').textContent).toBe('!')
    expect(within(row('src/same.ts')).queryByTitle(/./)).toBeNull()
    expect(within(row('src')).getByLabelText('modified')).toBeTruthy()

    // One button collapses every folder while any is open, and expands them
    // all once none is.
    fireEvent.click(screen.getByLabelText('Collapse all folders'))
    expect(screen.queryByTitle('src/app.ts')).toBeNull()
    fireEvent.click(screen.getByLabelText('Expand all folders'))
    expect(screen.getByTitle('src/app.ts')).toBeTruthy()
    expect(screen.getByLabelText('Collapse all folders')).toBeTruthy()
    // The full tree lists only what is on disk, so the deleted file is absent.
    expect(screen.queryByText('gone.ts')).toBeNull()
  })

  it('lists only changed files, flat first or as an open tree, each diff folded until shown', async () => {
    // The explorer's polls leave the diff body out, so until the Changes
    // pane's own fetch lands its diffs say they are loading, not that none
    // exist.
    const client = testQueryClient()
    const view = renderWithClient(explorer, client)
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy())
    view.rerender(<QueryClientProvider client={client}>{changesPane}</QueryClientProvider>)
    expect(screen.queryByText('Loading diff…')).toBeNull()
    fireEvent.click(screen.getByLabelText('Show all changes'))
    expect(screen.getAllByText('Loading diff…')).toHaveLength(3)
    expect(screen.queryByText('No textual diff')).toBeNull()
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    expect(screen.getByTitle('src/app.ts').textContent).toContain('src/app.ts')
    // The strip totals the shown files, then breaks them down by stage.
    expect(screen.getByText('+4').closest('.items-baseline')?.textContent)
      .toBe('total+4 −5·committed+1 −4·modified+1 −1·untracked+2')
    expect(screen.queryByRole('button', { name: /^src$/ })).toBeNull()
    expect(screen.getByText('alpha')).toBeTruthy()
    expect(screen.getAllByText('No textual diff')).toHaveLength(1)
    // Creating files and folding the whole tree belong to the explorer.
    for (const label of ['New file', 'New folder', 'Collapse all folders', 'Show ignored files']) {
      expect(screen.queryByLabelText(label)).toBeNull()
    }

    // One button folds every diff while any is open, and opens them all once
    // none is.
    fireEvent.click(screen.getByLabelText('Collapse all changes'))
    expect(screen.queryByText('needle1')).toBeNull()
    expect(screen.queryByText('alpha')).toBeNull()
    fireEvent.click(screen.getByLabelText('Show all changes'))
    expect(screen.getByText('needle1')).toBeTruthy()
    expect(screen.getByText('alpha')).toBeTruthy()

    // As a tree, folders start open; unchanged files are gone; a deletion
    // shows struck through and its name does not open it.
    fireEvent.click(screen.getByLabelText('Show as a tree'))
    await waitFor(() => expect(screen.getByText('app.ts')).toBeTruthy())
    expect(screen.queryByText('README.md')).toBeNull()
    expect(screen.queryByText('same.ts')).toBeNull()
    expect(screen.getByText('3 changed')).toBeTruthy()
    expect(screen.getByText('gone.ts').className).toContain('line-through')
    expect(screen.queryByTitle('Open gone.ts')).toBeNull()
    fireEvent.click(screen.getByTitle('Open src/app.ts'))
    expect(useUiStore.getState().activeTabs.s1).toBe('file:src/app.ts')

    // The filter matches paths as quick-open does, never a diff's lines.
    fireEvent.change(screen.getByLabelText('Filter changed files'), { target: { value: 'nw' } })
    expect(screen.getByText('1 of 3 changed')).toBeTruthy()
    expect(screen.queryByText('needle1')).toBeNull()
    fireEvent.change(screen.getByLabelText('Filter changed files'), { target: { value: 'alpha' } })
    expect(screen.getByText('No changes match “alpha”')).toBeTruthy()
    // The explorer keeps its own filter and view.
    expect(useUiStore.getState().paneView[VIEW]?.find).toBeUndefined()
  })

  // A rename's row shows both paths, so the filter matches either.
  it('filters a rename by its old path too', async () => {
    server.route(CHANGES, reply({
      ...PAYLOAD,
      files: PAYLOAD.files.map((f) => (f.path === 'src/app.ts' ? { ...f, status: 'renamed', oldPath: 'lib/legacy.ts' } : f)),
    }))
    useUiStore.getState().setPaneView(CHANGES_VIEW, { find: 'legacy' })
    renderChanges()
    await waitFor(() => expect(screen.getByText('1 of 3 changed')).toBeTruthy())
    expect(screen.getByTitle('lib/legacy.ts → src/app.ts')).toBeTruthy()
  })

  // A row opens and folds its own diff; only the name opens the file.
  it('opens one file’s diff from its row, in the tree and the flat list', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { flat: false })
    renderChanges()
    await waitFor(() => expect(row('src/app.ts')).toBeTruthy())

    fireEvent.click(row('src/app.ts'))
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    expect(screen.queryByText('alpha')).toBeNull()
    expect(useUiStore.getState().layouts.s1).toBeUndefined()
    expect(screen.getByLabelText('Hide the diff of src/app.ts').getAttribute('aria-expanded')).toBe('true')

    // The diff stays open across the flat list, and the chevron folds it.
    fireEvent.click(screen.getByLabelText('Show as a flat list'))
    expect(screen.getByText('needle1')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('Hide the diff of src/app.ts'))
    expect(screen.queryByText('needle1')).toBeNull()

    // Opening each one by hand turns the header button to "Collapse all".
    for (const path of ALL_PATHS) fireEvent.click(row(path))
    expect(screen.getByLabelText('Collapse all changes')).toBeTruthy()
  })

  it('names the diff base, and says what an unresolved base, a cut diff or a skipped folder leaves out', async () => {
    server.route(CHANGES, reply({ ...PAYLOAD, baseResolved: false, truncated: true, skipped: ['build/', 'weights.bin'] }))
    renderChanges()
    await waitFor(() => expect(screen.getByText('uncommitted only')).toBeTruthy())
    expect(screen.getByText('diff truncated (large changeset)')).toBeTruthy()
    expect(screen.getByTitle(BASE).textContent).toBe('origin/main')
    expect(screen.getByText('build/').nextElementSibling?.textContent).toBe('over 2,000 files, not diffed')
    expect(screen.getByText('weights.bin').nextElementSibling?.textContent).toBe('over 10 MB, not diffed')
  })

  // A skipped folder is a change, so the pane does not say there are none.
  it('lists a skipped folder when nothing else changed', async () => {
    server.route(CHANGES, reply({ ...PAYLOAD, files: [], diff: '', skipped: ['build/'] }))
    renderChanges()
    await waitFor(() => expect(screen.getByText('build/')).toBeTruthy())
    expect(screen.queryByText('No changes yet')).toBeNull()
  })

  // A workspace created at a commit has no base branch: its base is that
  // commit, named by its short sha.
  it('names a commit base by its short sha', async () => {
    const start = 'c0ffee'.padEnd(40, '0')
    checkout({ startCommit: start })
    renderWithClient(changesPane)
    await waitFor(() => expect(screen.getByTitle(BASE).textContent).toBe('c0ffee0'))
  })

  // The list below the header scales as a whole, diffs included, so its
  // rows and indents grow with the text; the header keeps its size.
  it('sizes the list from its menu, the text-size keys and a two-finger pinch', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ['src/app.ts'] })
    renderChanges()
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    const list = row('src/app.ts').closest<HTMLElement>('[style*="zoom"]')!
    const zoom = (): string => list.style.getPropertyValue('zoom')
    expect(list.contains(screen.getByText('needle1'))).toBe(true)
    expect(zoom()).toBe('1')

    fireEvent.click(screen.getByLabelText('Text size'))
    fireEvent.click(await screen.findByLabelText('Larger text'))
    fireEvent.click(screen.getByLabelText('Larger text'))
    expect(screen.getByText('14px')).toBeTruthy()
    expect(zoom()).toBe(String(14 / 12))

    const key = (k: string): void => {
      fireEvent.keyDown(row('src/app.ts'), { key: k, ctrlKey: !IS_MAC, metaKey: IS_MAC })
    }
    key('0')
    expect(zoom()).toBe('1')
    key('-')
    expect(useUiStore.getState().filesFontSize).toBe(11)

    // Fingers 100px apart spreading to 200 double the size the pinch began
    // at, up to the cap; lifting one ends it, so a lone finger's move is a
    // scroll. A pinch over the header, which does not scale, zooms the page.
    const touches = (...xs: number[]): { touches: { clientX: number; clientY: number }[] } => (
      { touches: xs.map((clientX) => ({ clientX, clientY: 0 })) })
    const filter = screen.getByLabelText('Filter changed files')
    fireEvent.touchStart(filter, touches(0, 100))
    fireEvent.touchMove(filter, touches(0, 150))
    expect(useUiStore.getState().filesFontSize).toBe(11)
    fireEvent.touchStart(list, touches(0, 100))
    fireEvent.touchMove(list, touches(0, 150))
    expect(useUiStore.getState().filesFontSize).toBe(17)
    fireEvent.touchMove(list, touches(0, 300))
    expect(useUiStore.getState().filesFontSize).toBe(24)
    fireEvent.touchMove(list, touches(0, 50))
    expect(useUiStore.getState().filesFontSize).toBe(9)
    fireEvent.touchEnd(list, touches(0))
    fireEvent.touchMove(list, touches(500))
    expect(useUiStore.getState().filesFontSize).toBe(9)
  })
})

describe('WorkspaceFiles changes, at scale', () => {
  // Opening the view with every diff open must not mount every diff: a
  // chunk mounts only once it comes near the screen, holding its height
  // until then.
  it('mounts a diff only when it comes near the screen', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS })
    intersection.startInView = false
    renderChanges()
    await waitFor(() => expect(screen.getByTitle('src/app.ts')).toBeTruthy())
    await waitFor(() => expect(observedElements()).toHaveLength(2))
    const [first] = observedElements()
    expect(screen.queryByText('needle1')).toBeNull()
    // app.ts's diff is a hunk header and four lines, 16.5px each.
    expect((first as HTMLElement).style.height).toBe(`${5 * 16.5}px`)

    act(() => intersect(true, [first]))
    expect(screen.getByText('needle1')).toBeTruthy()
    expect(screen.queryByText('alpha')).toBeNull()
    act(() => intersect(false, [first]))
    expect(screen.queryByText('needle1')).toBeNull()
  })

  // A diff mounts in 200-line chunks, but its words are paired over the
  // whole file: here the removed run starts on chunk 0's last line, and each
  // added line is still marked against its own removed line.
  it('marks the changed words of a run that a chunk edge cuts', async () => {
    const lines = [
      ...Array.from({ length: 198 }, (_, i) => ` line ${String(i)}`),
      '-import { alpha } from "./alpha"',
      '-import { beta } from "./beta"',
      '+import { alpha } from "./alpha-v2"',
      '+import { beta } from "./beta-v2"',
    ]
    server.route(CHANGES, reply({
      ...PAYLOAD,
      files: [{
        path: 'imports.ts', status: 'modified', additions: 2, deletions: 2, binary: false,
        stages: { modified: { additions: 2, deletions: 2 } },
      }],
      diff: `diff --git a/imports.ts b/imports.ts\n--- a/imports.ts\n+++ b/imports.ts\n@@ -1,200 +1,200 @@\n${lines.join('\n')}`,
    }))
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ['imports.ts'] })
    renderChanges()
    // The word tints are the only 0.4-alpha backgrounds.
    const marked = (): string[] => [...document.querySelectorAll('[class*="/0.4)]"]')].map((e) => e.textContent ?? '')
    await waitFor(() => expect(marked()).toEqual(['-v2', '-v2']))
  })

  // Past the poll's cap, a file the body left out loads its part once its
  // diff comes near the screen, in one batch with the others, and the end
  // of a part the cap cut loads the rest; both name the reading they
  // extend. A later reading keeps a loaded part while the file's header
  // (its blobs) is the same, and loads it again once that moves.
  it('loads what a cut diff left out as it comes near the screen, across readings', async () => {
    const DIFF = 'POST /api/workspace/s1/changes/diff'
    const [head, ...body] = PAYLOAD.diff!.split('\ndiff --git a/src/new.ts')[0].split('\n')
    const poll = (work: string, index: string): void => server.route(CHANGES, reply({
      ...PAYLOAD, work, truncated: true, diff: [head, `index ${index} 100644`, ...body, '@@CUT@@', ''].join('\n'),
    }))
    server.route(DIFF, ({ body: b }: { body: { work: string; skip?: number } }) => (b.work === 'w4' && !b.skip
      ? serverError('NOT_FOUND', 'gone', 404)
      : {
        diff: b.skip ? ` more1\n+more2${b.work}\n` : 'diff --git a/src/new.ts b/src/new.ts\n@@ -0,0 +1 @@\n+alpha\n'
          + `diff --git a/gone.ts b/gone.ts\n@@ -1 +0,0 @@\n-farewell${b.work}\n`,
      }))
    const asked = (): unknown[] => server.called(DIFF).map((c) => c.body)
    poll('w1', '111..222')
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS })
    const client = testQueryClient()
    renderWithClient(changesPane, client)
    await waitFor(() => expect(screen.getByText('more2w1')).toBeTruthy())
    await waitFor(() => expect(screen.getByText('alpha')).toBeTruthy())
    expect(screen.getByText('farewellw1')).toBeTruthy()
    expect(screen.getByText('needle1')).toBeTruthy()
    expect(screen.queryByText('Loading more…')).toBeNull()
    expect(asked()).toEqual([
      { base: 'abc1234def', work: 'w1', files: [{ path: 'src/app.ts' }], skip: 9 },
      { base: 'abc1234def', work: 'w1', files: [{ path: 'src/new.ts' }, { path: 'gone.ts' }] },
    ])
    const repoll = async (work: string, index: string): Promise<void> => {
      poll(work, index)
      await act(() => client.refetchQueries({ queryKey: ['changes', 's1'] }))
    }

    // The cut file's blobs are the same, so its page stays; the files the
    // poll left out load again for the new reading.
    await repoll('w2', '111..222')
    await waitFor(() => expect(screen.getByText('farewellw2')).toBeTruthy())
    expect(screen.getByText('more2w1')).toBeTruthy()
    expect(asked().slice(2)).toEqual([
      { base: 'abc1234def', work: 'w2', files: [{ path: 'src/new.ts' }, { path: 'gone.ts' }] },
    ])

    // A new blob: the old page goes, and the rest loads again.
    await repoll('w3', '111..333')
    await waitFor(() => expect(screen.getByText('more2w3')).toBeTruthy())
    expect(screen.queryByText('more2w1')).toBeNull()
    expect(asked()).toContainEqual({ base: 'abc1234def', work: 'w3', files: [{ path: 'src/app.ts' }], skip: 9 })

    // A left-out part whose reload fails is not shown as current.
    await repoll('w4', '111..333')
    await waitFor(() => expect(screen.queryByText('farewellw3')).toBeNull())
    // Both files of the failed batch say so.
    expect(screen.getAllByText('Diff not loaded')).toHaveLength(2)
    expect(screen.queryByText('alpha')).toBeNull()
    expect(screen.getByText('more2w3')).toBeTruthy()
  })

  // Every reader of a workspace's changes shares one query, which carries
  // the diff body while any of them shows it.
  it('polls once for the git status strip, the explorer and the Changes pane together', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS })
    const client = testQueryClient()
    renderWithClient(<><GitStatusBar workspaceId="s1" />{explorer}{changesPane}</>, client)
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    const active = client.getQueryCache().findAll({ queryKey: ['changes', 's1'], type: 'active' })
    expect(active.map((q) => q.queryKey)).toEqual([['changes', 's1']])
    // Mounted together, they ask for everything any of them wants at once.
    expect(server.called(CHANGES).map((c) => c.query.toString())).toEqual(['diff=1&listing=full'])
  })

  // A file pane stays mounted when its workspace is no longer on screen.
  // It neither polls nor makes the query fetch when the others go away.
  it('fetches nothing for a hidden reader once the others unmount', async () => {
    let seen: WorkspaceChanges | undefined
    function HiddenPane(): null {
      seen = useWorkspaceChanges('s1', { poll: false }).data
      return null
    }
    const client = testQueryClient()
    const view = renderWithClient(<><GitStatusBar workspaceId="s1" /><HiddenPane /></>, client)
    await waitFor(() => expect(seen).toBeDefined())
    view.rerender(<QueryClientProvider client={client}><HiddenPane /></QueryClientProvider>)
    await new Promise((r) => setTimeout(r, 50))
    expect(server.called(CHANGES)).toHaveLength(1)
  })

  // Opening the pane focuses its filter, so typing filters with no click.
  // Cmd/Ctrl-F searches the diffs instead: across files in the order shown,
  // unfolding what a match sits in.
  // A phone skips the focus, which would raise the soft keyboard.
  it('focuses its filter when opened, except on a phone, and finds across the diffs on Cmd/Ctrl-F', async () => {
    const scrolled: Element[] = []
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    useUiStore.getState().setPaneView(CHANGES_VIEW, { flat: false, collapsed: ['src'], openDiffs: ['src/app.ts'] })
    renderChanges()
    await waitFor(() => expect(screen.getByTitle('src')).toBeTruthy())
    const filter = screen.getByLabelText('Filter changed files')
    for (const phone of [true, false]) {
      vi.stubGlobal('matchMedia', (q: string) => ({ matches: phone, media: q, addEventListener() {}, removeEventListener() {} }))
      act(() => useUiStore.getState().openChanges('s1'))
      await waitFor(() => expect(useUiStore.getState().findPending).toBeNull())
      expect(document.activeElement === filter).toBe(!phone)
    }

    const ctrlF = (el: Element): void => {
      fireEvent.keyDown(el, { key: 'f', code: 'KeyF', ctrlKey: !IS_MAC, metaKey: IS_MAC })
    }
    ctrlF(screen.getByTitle('src'))
    const find = screen.getByRole('textbox', { name: 'Find' })
    expect(document.activeElement).toBe(find)
    const status = (): string => screen.getByRole('status').textContent ?? ''
    const current = (): Element | null => document.querySelector('[data-find-current]')

    // "l" is in old and needle1 (src/app.ts), then alpha (src/new.ts). The
    // first match opens the folder it is in, and scrolls to it.
    fireEvent.change(find, { target: { value: 'l' } })
    await waitFor(() => expect(status()).toBe('1 of 3'))
    expect(current()?.parentElement?.textContent).toBe('old')
    expect(scrolled.at(-1)).toBe(current())
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(status()).toBe('2 of 3')
    expect(current()?.parentElement?.textContent).toBe('needle1')
    // The next match is in a folded diff, which unfolds.
    fireEvent.keyDown(find, { key: 'Enter' })
    expect(status()).toBe('3 of 3')
    expect(current()?.parentElement?.textContent).toBe('alpha')
    expect(useUiStore.getState().paneView[CHANGES_VIEW]?.openDiffs).toEqual(['src/app.ts', 'src/new.ts'])
    fireEvent.keyDown(find, { key: 'Enter', shiftKey: true })
    expect(status()).toBe('2 of 3')

    // Only the files the filter shows are searched.
    fireEvent.change(filter, { target: { value: 'app' } })
    await waitFor(() => expect(status()).toMatch(/ of 2$/))

    // Escape closes the bar and clears the marks; Cmd/Ctrl-F brings the
    // query back.
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Find' }), { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Find' })).toBeNull()
    expect(current()).toBeNull()
    ctrlF(screen.getByTitle('src/app.ts'))
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Find' }).value).toBe('l')
  })
})

describe('WorkspaceFiles changes, find at scale', () => {
  // The editor's count stops at MAX_COUNTED; stepping here walks the
  // counted matches, so the Changes pane counts them all.
  it('steps to every match, past the editor count cap', async () => {
    // Never near the screen, so only the chunk holding the current match
    // mounts.
    vi.stubGlobal('IntersectionObserver', class {
      observe(): void {}
      unobserve(): void {}
    })
    Element.prototype.scrollIntoView = () => {}
    const n = MAX_COUNTED + 2
    const body = Array.from({ length: n }, () => '+x').join('\n')
    server.route(CHANGES, reply({
      ...PAYLOAD,
      files: [{
        path: 'big.txt', status: 'added', additions: n, deletions: 0, binary: false,
        stages: { untracked: { additions: n, deletions: 0 } },
      }],
      diff: `diff --git a/big.txt b/big.txt\n--- /dev/null\n+++ b/big.txt\n@@ -0,0 +1,${n} @@\n${body}`,
    }))
    renderChanges()
    await waitFor(() => expect(screen.getByTitle('big.txt')).toBeTruthy())
    fireEvent.keyDown(screen.getByTitle('big.txt'), { key: 'f', code: 'KeyF', ctrlKey: !IS_MAC, metaKey: IS_MAC })
    const find = screen.getByRole('textbox', { name: 'Find' })
    fireEvent.change(find, { target: { value: 'x' } })
    const status = (): string => screen.getByRole('status').textContent ?? ''
    await waitFor(() => expect(status()).toBe(`1 of ${n}`))
    fireEvent.keyDown(find, { key: 'Enter', shiftKey: true })
    expect(status()).toBe(`${n} of ${n}`)
    // The last line's chunk mounted to show it.
    expect(document.querySelector('[data-find-current]')?.closest('.flex')?.textContent).toBe(`${n}+x`)
  })
})

describe('git status changes', () => {
  it('says where HEAD stands, totals the changed lines and opens the changes view', async () => {
    server.route(CHANGES, reply({ ...PAYLOAD, comparison: { ref: 'origin/main', ahead: 2, behind: 0 } }))
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    const button = await screen.findByTitle('Review changes')
    expect(button.textContent).toBe('+4 −5')
    expect(screen.getByTitle('Review commits').textContent).toBe('2 ahead of origin/main')
    fireEvent.click(button)
    expect(useUiStore.getState().activeTabs.s1).toBe(CHANGES_TARGET)
    expect(useUiStore.getState().findPending).toBe(CHANGES_TARGET)
  })

  // A fork that caught up with its upstream rewrote the base under the
  // workspace, which says so and what to run (docs/repo-forks.md).
  it('says when its base branch was rewritten under it, and how to rebase onto the new one', async () => {
    server.route(CHANGES, reply({ ...PAYLOAD, comparison: { ref: 'origin/main', ahead: 3, behind: 2, rewritten: true } }))
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    const badge = await screen.findByText('base rewritten')
    expect(badge.getAttribute('title')).toContain('was rewritten since this workspace started')
    expect(badge.getAttribute('title')).toContain('Run `git rebase origin/main`')
  })

  // A reload (a server switch in the desktop shell) starts with an empty
  // query cache; the bar shows the last answer, muted, until a read lands.
  it('shows the last answer saved across a reload until a read lands', async () => {
    server.route(CHANGES, reply({ ...PAYLOAD, comparison: { ref: 'origin/main', ahead: 2, behind: 0 } }))
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    expect((await screen.findByTitle('Review changes')).parentElement!.className).not.toContain('opacity-60')
    cleanup()

    server.route(CHANGES, () => new Promise(() => {}))
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    expect(screen.getByTitle('Review changes').textContent).toBe('+4 −5')
    expect(screen.getByTitle('Review changes').parentElement!.className).toContain('opacity-60')
    expect(screen.getByTitle('Review commits').textContent).toBe('2 ahead of origin/main')
  })

  // A failed poll keeps the last answer in the cache; no reader may pass
  // it off as current.
  it('says when a poll fails instead of showing the last answer', async () => {
    const client = testQueryClient()
    const view = renderWithClient(<><GitStatusBar workspaceId="s1" />{explorer}</>, client)
    await screen.findByTitle('Review changes')
    await waitFor(() => expect(screen.getByText('README.md')).toBeTruthy())

    server.route(CHANGES, () => serverError('INTERNAL', 'origin/main does not resolve', 500))
    await act(() => client.refetchQueries({ queryKey: ['changes', 's1'] }))
    await waitFor(() => expect(screen.getByText('Git status unavailable: origin/main does not resolve')).toBeTruthy())
    expect(screen.queryByTitle('Review changes')).toBeNull()
    expect(screen.getByText(/Not up to date: origin\/main does not resolve/)).toBeTruthy()

    server.route(CHANGES, reply(PAYLOAD))
    await act(() => client.refetchQueries({ queryKey: ['changes', 's1'] }))
    await waitFor(() => expect(screen.queryByText(/Not up to date/)).toBeNull())
    await screen.findByTitle('Review changes')
    expect(screen.queryByText(/Git status unavailable/)).toBeNull()

    // The diffs a failed fetch never brought are not shown as loading.
    server.route(CHANGES, (call: { query: URLSearchParams }) => (
      call.query.get('diff') === '1' ? serverError('INTERNAL', 'exec failed', 500) : reply(PAYLOAD)(call)
    ))
    act(() => useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS }))
    view.rerender(<QueryClientProvider client={client}><GitStatusBar workspaceId="s1" />{changesPane}</QueryClientProvider>)
    await waitFor(() => expect(screen.getAllByText('Diff not loaded')).toHaveLength(3))
    expect(screen.queryByText('Loading diff…')).toBeNull()
  })

  // The strip's one poll also keeps the explorer's paths ready before it
  // opens, and the server leaves them out while they hold still.
  it('carries the listing in its own poll, sent again only when it changed', async () => {
    const client = testQueryClient()
    renderWithClient(<GitStatusBar workspaceId="s1" />, client)
    await waitFor(() => expect(client.getQueryData(['files', 's1'])).toEqual(LISTING))
    expect(server.called(CHANGES)[0].query.get('listing')).toBe('paths')

    await client.refetchQueries({ queryKey: ['changes', 's1'] })
    expect(server.called(CHANGES).at(-1)?.query.get('known')).toBe('v1')
    expect(client.getQueryData(['files', 's1'])).toEqual(LISTING)
    expect(new Set(server.calls.map((c) => c.path))).toEqual(new Set(['/api/workspace/s1/changes']))
  })
})

describe('a Changes pane on a range', () => {
  const COMPARE = 'GET /api/workspace/s1/compare'
  const sha = (c: string): string => c.repeat(40)
  const comparison = (over: Partial<WorkspaceComparison> = {}): WorkspaceComparison => ({
    base: sha('a'), work: sha('b'), baseResolved: true, truncated: false,
    files: [{ path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1, binary: false, stages: { committed: { additions: 2, deletions: 1 } } }],
    diff: PAYLOAD.diff!.split('diff --git a/src/new.ts')[0],
    ...over,
  })
  /** The pane on `range`, as the only tab of the workspace's layout. */
  const renderRange = (range: ChangesRange): void => {
    const target = changesTarget(range)
    useUiStore.setState({ layouts: { s1: [{ tabs: [target], active: target }] } })
    useUiStore.getState().setPaneView(paneViewKey('s1', target), { openDiffs: ['src/app.ts'] })
    renderWithClient(<><GitStatusBar workspaceId="s1" /><WorkspaceFiles workspaceId="s1" changedOnly range={range} /></>)
  }
  const tabs = (): string[] => useUiStore.getState().layouts.s1.flatMap((g) => g.tabs)
  beforeEach(() => {
    server.route(COMPARE, comparison())
    server.route('GET /api/repo/repo-1/branches', { branches: ['main', 'dev'], defaultBranch: 'main' })
  })

  // Two refs compare through their own route, and the strip's poll
  // stays the workspace's own, without the body only the range shows. An
  // end picked here retargets this pane in place.
  it('compares two refs, and retargets in place when an end is picked', async () => {
    const range = { from: 'main', to: sha('b') }
    renderRange(range)
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    expect(server.called(COMPARE)[0].query.toString()).toBe(`from=main&to=${sha('b')}`)
    expect(screen.getByTitle('Compare from').textContent).toBe('main')
    expect(screen.getByTitle('Compare to').textContent).toBe('bbbbbbb')
    expect(server.called(CHANGES).every((c) => c.query.get('diff') === '0' && !c.query.has('base'))).toBe(true)

    // Back to the one commit, as git show shows it.
    fireEvent.click(screen.getByTitle('Compare from'))
    fireEvent.click(await within(await screen.findByRole('listbox')).findByText('Parent'))
    expect(tabs()).toEqual([changesTarget({ to: sha('b') })])
    useUiStore.setState({ layouts: { s1: [{ tabs: [changesTarget(range)], active: changesTarget(range) }] } })

    fireEvent.click(screen.getByTitle('Compare to'))
    fireEvent.click(await within(await screen.findByRole('listbox')).findByText('Working tree'))
    expect(tabs()).toEqual([changesTarget({ from: 'main', to: WORKTREE_REF })])
    fireEvent.click(screen.getByText('Review diff'))
    expect(tabs()).toContain(CHANGES_TARGET)
  })

  // Ending at the working tree is the workspace's changes read against
  // another base, polled apart from the strip's.
  it('reads a range ending at the working tree as changes against its start', async () => {
    renderRange({ from: 'dev', to: WORKTREE_REF })
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    const ranged = server.called(CHANGES).filter((c) => c.query.get('base') === 'dev')
    expect(ranged.map((c) => c.query.get('diff'))).toContain('1')
    expect(server.called(CHANGES).filter((c) => !c.query.has('base')).every((c) => c.query.get('diff') === '0')).toBe(true)
    expect(server.called(COMPARE)).toEqual([])
    expect(screen.getByTitle('Compare to').textContent).toBe('Working tree')
  })

  // One commit is headed by its message, and its parent opens its own pane.
  it('shows one commit under its message', async () => {
    server.route(COMPARE, comparison({
      commit: { sha: sha('b'), parents: [sha('a')], author: 'Tess', time: 1_700_000_000, message: 'Fix the thing\n\nBecause it broke.' },
    }))
    renderRange({ to: sha('b') })
    await waitFor(() => expect(screen.getByText('Fix the thing')).toBeTruthy())
    expect(screen.getByText('Because it broke.')).toBeTruthy()
    expect(screen.getByTitle('Compare from').textContent).toBe('parent')
    fireEvent.click(screen.getByTitle(`Show ${sha('a')}`))
    expect(tabs()).toContain(changesTarget({ to: sha('a') }))
  })
})


// A workspace with several checkouts (docs/project-repos.md): its git views
// describe the one a switcher picks, whose changes are relative to it while
// the tree is of the whole workspace dir.
describe('git views by checkout', () => {
  const NESTED: WorkspaceFilesData = {
    ...LISTING,
    paths: ['notes.md', 'api/main.go', 'web/README.md', 'web/src/app.ts', 'web/src/new.ts', 'web/src/same.ts'],
    conflicted: ['web/README.md'],
  }
  /** Each checkout's own answer: `web` has the fixture's changes, `api` none. */
  const byRepo = ({ query }: { query: URLSearchParams }): WorkspaceChanges => {
    const payload = query.get('repo') === 'web' ? { ...PAYLOAD, branch: 'web-base' } : { ...PAYLOAD, branch: 'api-base', files: [], diff: '' }
    const { diff, ...bare } = payload
    const answer = query.get('diff') === '0' ? bare : { ...bare, diff }
    return query.get('listing') && query.get('known') !== NESTED.version ? { ...answer, listing: NESTED } : answer
  }
  const nested = (cwd: string): void => {
    useUiStore.getState().receiveSnapshot(serverSnapshot({
      workspaces: [workspaceEntry({
        repos: [{ repoId: 'repo-api', path: 'api', baseBranch: 'main' }, { repoId: 'repo-web', path: 'web', baseBranch: 'dev' }],
        cwd,
      })],
    }))
  }
  const switcher = (): HTMLSelectElement => screen.getAllByRole<HTMLSelectElement>('combobox', { name: 'Repo' })[0]
  beforeEach(() => {
    server.route(CHANGES, byRepo)
    useUiStore.setState({ checkoutPicks: {} })
  })

  it('shows the checkout the workspace\'s cwd is in, and switches every view together', async () => {
    nested('web')
    renderWithClient(<><GitStatusBar workspaceId="s1" />{changesPane}</>)
    await waitFor(() => expect(row('web/src/app.ts')).toBeTruthy())
    // Asked of the one checkout, and placed under its folder.
    expect(server.called(CHANGES).every((c) => c.query.get('repo') === 'web')).toBe(true)
    expect(screen.getByTitle(BASE).textContent).toBe('origin/dev')
    expect([...switcher().options].map((o) => o.textContent)).toEqual(['api/', 'web/'])
    expect(screen.getAllByRole('combobox', { name: 'Repo' })).toHaveLength(2)

    // A file opens by its place in the workspace; its diff is loaded by its
    // place in the checkout.
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ['web/src/app.ts'] })
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    fireEvent.click(screen.getByTitle('Open web/src/app.ts'))
    expect(useUiStore.getState().layouts.s1.flatMap((g) => g.tabs)).toContain('file:web/src/app.ts')

    fireEvent.change(switcher(), { target: { value: 'api' } })
    await waitFor(() => expect(screen.getByText('No changes yet')).toBeTruthy())
    expect(server.called(CHANGES).at(-1)?.query.get('repo')).toBe('api')
    expect(screen.getByTitle(BASE).textContent).toBe('origin/main')
  })

  // The answer saved across a reload describes one checkout, so it is not
  // shown for another.
  it('empties the strip on a switch until the picked checkout answers', async () => {
    nested('web')
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    await screen.findByTitle('Review changes')
    cleanup()

    renderWithClient(<GitStatusBar workspaceId="s1" />)
    expect(screen.getByText(/web-base/)).toBeTruthy()
    await waitFor(() => expect(screen.getByTitle('Review changes').parentElement!.className).not.toContain('opacity-60'))
    server.route(CHANGES, () => new Promise(() => {}))
    fireEvent.change(switcher(), { target: { value: 'api' } })
    expect(switcher().value).toBe('api')
    expect(screen.queryByText(/web-base/)).toBeNull()
    expect(screen.queryByTitle('Review changes')).toBeNull()
  })

  // One checkout failing to read leaves the others a pick away.
  it('keeps the picker when the shown checkout cannot be read', async () => {
    nested('web')
    server.route(CHANGES, (call: { query: URLSearchParams }) => (
      call.query.get('repo') === 'web' ? serverError('INTERNAL', 'origin/dev does not resolve', 500) : byRepo(call)
    ))
    renderWithClient(<GitStatusBar workspaceId="s1" />)
    await screen.findByText('Git status unavailable: origin/dev does not resolve')
    fireEvent.change(switcher(), { target: { value: 'api' } })
    await waitFor(() => expect(screen.getByText(/api-base/)).toBeTruthy())
    expect(screen.queryByText(/Git status unavailable/)).toBeNull()
  })

  it('colors the whole workspace\'s tree with the shown checkout\'s changes', async () => {
    nested('web')
    useUiStore.getState().setPaneView(VIEW, { expanded: ['web', 'web/src'] })
    renderExplorer()
    await waitFor(() => expect(within(row('web/src/app.ts')).getByText('+2')).toBeTruthy())
    expect(within(row('web/src/app.ts')).getByText('app.ts').className).toContain('text-warning')
    expect(within(row('web/README.md')).getByTitle('Conflicted').textContent).toBe('!')
    // Outside the shown checkout nothing is marked.
    expect(within(row('notes.md')).queryByTitle(/./)).toBeNull()
    expect(within(row('api')).queryByLabelText('modified')).toBeNull()
  })

  it('says a workspace with no repos has none, in the git status strip and the Changes pane', async () => {
    useUiStore.getState().receiveSnapshot(serverSnapshot({ workspaces: [workspaceEntry({ repos: [] })] }))
    renderWithClient(<><GitStatusBar workspaceId="s1" />{changesPane}</>)
    expect(screen.getByText('No repos')).toBeTruthy()
    await waitFor(() => expect(screen.getByText('This workspace has no repos')).toBeTruthy())
    expect(screen.queryByRole('combobox', { name: 'Repo' })).toBeNull()
    expect(server.called(CHANGES).every((c) => !c.query.has('repo'))).toBe(true)
  })
})

describe('the Changes pane’s scroll position', () => {
  /**
   * jsdom lays nothing out, so each scroller gets a geometry: every element
   * inside it is 10px tall, in a 100px window, and the position is kept.
   */
  const at = new WeakMap<Element, number>()
  const stubbed = ['scrollHeight', 'clientHeight', 'scrollTop'] as const
  const height = (el: Element): number => el.querySelectorAll('*').length * 10
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get(this: Element) { return height(this) } })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
      configurable: true,
      get(this: Element) { return at.get(this) ?? 0 },
      set(this: Element, v: number) { at.set(this, Math.max(0, Math.min(v, height(this) - 100))) },
    })
  })
  afterEach(() => {
    for (const key of stubbed) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[key]
  })

  // After a reload the saved position is further down than the rows alone
  // reach; it is put back once the open diffs render, and the clamped
  // scrolls on the way there are not saved over it.
  it('comes back as the diffs render, then follows the user’s scrolling', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS, scroll: 800 })
    intersection.startInView = false
    renderChanges()
    await waitFor(() => expect(row('src/app.ts')).toBeTruthy())
    const list = row('src/app.ts').closest<HTMLElement>('.overflow-y-auto')!
    expect(list.scrollTop).toBeLessThan(800)
    fireEvent.scroll(list)
    expect(useUiStore.getState().paneView[CHANGES_VIEW]?.scroll).toBe(800)

    act(() => intersect())
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    await waitFor(() => expect(list.scrollTop).toBe(800))
    list.scrollTop = 120
    fireEvent.scroll(list)
    expect(useUiStore.getState().paneView[CHANGES_VIEW]?.scroll).toBe(120)
  })

  // A position the content no longer reaches (a diff closed, a file cut
  // short) is given up on as soon as anything else scrolls, here find, and
  // that scroll stays put through later renders and is saved.
  it('gives up on a position out of reach once something else scrolls', async () => {
    useUiStore.getState().setPaneView(CHANGES_VIEW, { openDiffs: ALL_PATHS, scroll: 99_999 })
    intersection.startInView = false
    renderChanges()
    await waitFor(() => expect(row('src/app.ts')).toBeTruthy())
    const list = row('src/app.ts').closest<HTMLElement>('.overflow-y-auto')!
    list.scrollTop = 100
    fireEvent.scroll(list)
    expect(useUiStore.getState().paneView[CHANGES_VIEW]?.scroll).toBe(100)

    act(() => intersect())
    await waitFor(() => expect(screen.getByText('needle1')).toBeTruthy())
    expect(list.scrollTop).toBe(100)
  })
})

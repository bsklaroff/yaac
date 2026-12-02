import { Children, createContext, memo, useContext, useMemo, useState, type JSX, type ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSlug from 'rehype-slug'
import { useQuery } from '@tanstack/react-query'
import { CodeView } from '#components/DiffView'
import {
  InlineBudget, fileLinksIn, imageDataUrl, linkedCheckoutPath, resolveFilePath, type CheckoutFiles, type FileRef,
} from '#lib/files'
import { languageForFence, type HighlightLanguage } from '#lib/highlight'
import { usePaneCwd } from '#lib/checkouts'
import { useUiStore } from '#lib/store'
import { useWorkspaceFiles } from '#lib/useWorkspaceChanges'

/**
 * Renders agent markdown in the chat pane. Raw HTML stays disabled
 * (react-markdown's default) because the text may echo untrusted repository
 * content. Elements are styled individually with tight margins so a one-line
 * reply stays one line high. `MarkdownDocument` renders a checkout file
 * instead, as a document, for the file pane's preview.
 *
 * Under a `FileLinksContext`, paths of files in the checkout open the file
 * pane on click: in prose, as inline code, or as a link's target (claude
 * writes `[main.ts:12](src/main.ts#L12)`), at the line they name. Matching
 * is the terminal's (`fileLinksIn`).
 */

/**
 * The checkout's listing to match paths against, and what opens a file.
 * Only the live chat pane provides one; a stopped workspace has no file
 * pane, so its transcript leaves paths as text.
 */
export interface FileLinks extends CheckoutFiles {
  open: (file: FileRef) => void
}

export const FileLinksContext = createContext<FileLinks | null>(null)

/** File links that open the file pane, matched against the listing the
 *  changes poll keeps, reading relative paths from `cwd` (`usePaneCwd`);
 *  null until the listing lands. */
export function useFileLinks(workspaceId: string, cwd?: string): FileLinks | null {
  const listing = useWorkspaceFiles(workspaceId)
  const from = usePaneCwd(workspaceId, cwd)
  // Keyed on the fields links read, so a listing change elsewhere (its
  // ignored entries) does not re-render every link.
  const root = listing?.root
  const paths = listing?.paths
  return useMemo(() => root !== undefined && paths ? {
    root,
    cwd: from,
    paths: new Set(paths),
    open: ({ path, line }) => useUiStore.getState().openFile(workspaceId, path, line),
  } : null, [root, from, paths, workspaceId])
}

const LINK_CLASS = 'text-info underline decoration-info/40 underline-offset-2 hover:decoration-info'

/**
 * Opens one file. A span rather than a button, so a long path wraps. The
 * click stops here, since a tool row's label sits inside its toggle.
 */
export function FileLink({ file, children }: { file: FileRef; children: ReactNode }): ReactNode {
  const links = useContext(FileLinksContext)
  if (!links) return children
  return (
    <span
      role="link"
      tabIndex={0}
      title={file.line === undefined ? file.path : `${file.path}:${file.line}`}
      onClick={(e) => {
        e.stopPropagation()
        links.open(file)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') links.open(file)
      }}
      className={`${LINK_CLASS} cursor-pointer`}
    >
      {children}
    </span>
  )
}

/**
 * Opens a web page in a new tab, which the desktop and iPhone apps hand to
 * the system browser. A span for the same reasons as `FileLink`.
 */
function WebLink({ url }: { url: string }): JSX.Element {
  const open = (): void => void window.open(url, '_blank', 'noopener,noreferrer')
  return (
    <span
      role="link"
      tabIndex={0}
      title={url}
      onClick={(e) => {
        e.stopPropagation()
        open()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') open()
      }}
      className={`${LINK_CLASS} cursor-pointer`}
    >
      {url}
    </span>
  )
}

/** An http(s) URL in plain text, less punctuation that may follow it. */
const WEB_URL = /\bhttps?:\/\/[^\s'"`<>]*[^\s'"`<>.,;:!?\]}]/g

/**
 * The web URLs in `text`. A closing `)` stays only while it closes a `(` in
 * the URL, as in GFM's autolinks (`wiki/Foo_(bar)`).
 */
function webLinksIn(text: string): Array<{ start: number; end: number; url: string }> {
  return Array.from(text.matchAll(WEB_URL), (m) => {
    let url = m[0]
    while (url.endsWith(')') && url.split(')').length > url.split('(').length) url = url.slice(0, -1)
    return { start: m.index, end: m.index + url.length, url }
  })
}

/**
 * `children` with the file paths in their text made into links, and with
 * `web`, its URLs. Only text that is not markdown asks for URLs (a tool
 * call's label): gfm links a markdown URL itself, so one left unlinked there
 * is a link's label, which must not link again. `about` is the file the text
 * is about, if known: a link to it that names no line takes `about`'s (a
 * Read call's title, whose line is in its location).
 */
export function Linked({ children, about, web = false }: {
  children: ReactNode
  about?: FileRef
  web?: boolean
}): ReactNode {
  const links = useContext(FileLinksContext)
  return Children.map(children, (child) => {
    if (typeof child !== 'string') return child
    const found = [
      ...(web ? webLinksIn(child) : []),
      ...(links ? fileLinksIn(child, links) : []),
    ].sort((a, b) => a.start - b.start)
    if (found.length === 0) return child
    const out: ReactNode[] = []
    let at = 0
    for (const link of found) {
      // A path inside a URL is part of the URL.
      if (link.start < at) continue
      out.push(child.slice(at, link.start))
      if ('url' in link) out.push(<WebLink key={link.start} url={link.url} />)
      else {
        const { start, end, ...file } = link
        const ref = file.line === undefined && file.path === about?.path ? about : file
        out.push(<FileLink key={start} file={ref}>{child.slice(start, end)}</FileLink>)
      }
      at = link.end
    }
    out.push(child.slice(at))
    return out
  })
}

/** Inline code, as a link when it is exactly a file's path. */
function InlineCode({ children }: { children: ReactNode }): JSX.Element {
  const links = useContext(FileLinksContext)
  const file = links && typeof children === 'string' ? resolveFilePath(children, links) : undefined
  const code = <code className="rounded bg-selected px-1 py-px font-mono text-[0.9em] text-text">{children}</code>
  return file === undefined ? code : <FileLink file={file}>{code}</FileLink>
}

/** The file a link's target names, at the line of a `:12` or `#L12`. */
function hrefFile(href: string | undefined, links: FileLinks | null): FileRef | undefined {
  if (!href || !links) return undefined
  let decoded = href.replace(/[#?].*$/, '')
  try {
    decoded = decodeURIComponent(decoded)
  } catch {
    // Not percent-encoded after all; match it as written.
  }
  const file = resolveFilePath(decoded, links)
  const anchor = /#L(\d+)/.exec(href)?.[1]
  return file && anchor ? { path: file.path, line: Number(anchor) } : file
}

/** The text and language of a fenced code block, from its hast node. */
function fencedCode(node: unknown): { text: string; language: HighlightLanguage | null } | undefined {
  const pre = (node ?? {}) as { children?: Array<{ tagName?: string; properties?: { className?: unknown }; children?: Array<{ value?: unknown }> }> }
  const code = pre.children?.[0]
  if (code?.tagName !== 'code') return undefined
  const text = (code.children ?? []).map((c) => (typeof c.value === 'string' ? c.value : '')).join('')
  const classes = code.properties?.className
  const names = Array.isArray(classes) ? classes.map(String) : typeof classes === 'string' ? [classes] : []
  const fence = names.find((c) => c.startsWith('language-'))?.slice('language-'.length) ?? ''
  return { text, language: languageForFence(fence) }
}

/** A fenced code block, drawn with `CodeView` inside a card. */
function CodeBlock({ text, language }: { text: string; language: HighlightLanguage | null }): JSX.Element {
  // Drop the fence's trailing newline. Lines are taken literally (not via
  // `codeLines`) so text that looks like line numbers is kept.
  const lines = useMemo(
    () => text.replace(/\n$/, '').split('\n').map((line) => ({ text: line })),
    [text],
  )
  return (
    <pre className="my-1.5 overflow-x-auto rounded-md border border-line bg-selected px-2.5 py-1.5">
      <code>
        <CodeView lines={lines} language={language} />
      </code>
    </pre>
  )
}

/**
 * Link used for both links and images. react-markdown's default
 * `urlTransform` has already blanked unsafe protocols such as `javascript:`
 * and `data:`; passing a custom `urlTransform` would replace that check.
 *
 * Nothing in its label links again. claude often labels a link with a
 * backticked path, and a file link inside would take the click: inside a
 * file link it opens the file without the line, inside a web link the
 * click opens both.
 */
function Link({ href, children }: { href?: string; children: ReactNode }): JSX.Element {
  const file = hrefFile(href, useContext(FileLinksContext))
  const label = <FileLinksContext.Provider value={null}>{children}</FileLinksContext.Provider>
  if (file !== undefined) return <FileLink file={file}>{label}</FileLink>
  return (
    <a href={href} target="_blank" rel="noreferrer noopener" className={LINK_CLASS}>
      {label}
    </a>
  )
}

/**
 * Block code is rendered from `pre` without recursing into its children, so
 * the `code` override only ever sees inline code.
 */
const COMPONENTS: Components = {
  pre: ({ node, children }) => {
    const fenced = fencedCode(node)
    return fenced ? <CodeBlock text={fenced.text} language={fenced.language} /> : <pre>{children}</pre>
  },
  code: ({ children }) => <InlineCode>{children}</InlineCode>,
  p: ({ children }) => <p className="my-1.5 first:mt-0 last:mb-0"><Linked>{children}</Linked></p>,
  h1: ({ children }) => <h1 className="mb-1 mt-2.5 text-lg font-semibold first:mt-0"><Linked>{children}</Linked></h1>,
  h2: ({ children }) => <h2 className="mb-1 mt-2.5 text-[0.95rem] font-semibold first:mt-0"><Linked>{children}</Linked></h2>,
  h3: ({ children }) => <h3 className="mb-1 mt-2 font-semibold first:mt-0"><Linked>{children}</Linked></h3>,
  h4: ({ children }) => <h4 className="mb-1 mt-2 font-semibold first:mt-0"><Linked>{children}</Linked></h4>,
  ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-5 first:mt-0 last:mb-0">{children}</ul>,
  ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-5 first:mt-0 last:mb-0">{children}</ol>,
  li: ({ children }) => <li className="pl-0.5 marker:text-subtle"><Linked>{children}</Linked></li>,
  blockquote: ({ children }) => (
    <blockquote className="my-1.5 border-l-2 border-line pl-2.5 text-muted">{children}</blockquote>
  ),
  hr: () => <hr className="my-2.5 border-line" />,
  strong: ({ children }) => <strong className="font-semibold text-text"><Linked>{children}</Linked></strong>,
  em: ({ children }) => <em><Linked>{children}</Linked></em>,
  a: ({ href, children }) => <Link href={href}>{children}</Link>,
  // Images render as links, never fetched: an automatic <img> request could
  // exfiltrate data encoded in a URL from untrusted content. Don't rely on
  // the server's CSP for this; the dev server sets none.
  img: ({ src, alt, title }) => (
    <Link href={typeof src === 'string' ? src : undefined}>{alt || title || 'image'}</Link>
  ),
  table: ({ children }) => (
    <div className="my-1.5 overflow-x-auto">
      <table className="w-full border-collapse text-md">{children}</table>
    </div>
  ),
  th: ({ children }) => (
    <th className="border border-line bg-selected px-2 py-1 text-left font-semibold"><Linked>{children}</Linked></th>
  ),
  td: ({ children }) => <td className="border border-line px-2 py-1 align-top"><Linked>{children}</Linked></td>,
}

const PLUGINS = [remarkGfm]

/** A fence's opening or closing line: its marker, and what follows it. The
 *  line may end in the `\r` of a CRLF text. */
const FENCE = /^ {0,3}(`{3,}|~{3,})([^\r]*)\r?$/

/** A line that starts a block which can only be read with the rest of the
 *  text: a link or footnote definition, or HTML that runs past blank lines.
 *  Either counts inside a quote or a list item too. */
const WHOLE_ONLY = /^(?:[ \t]*(?:>|[-*+]|\d{1,9}[.)]))*[ \t]*(\[[^\]]+\]:|<(!--|\?|![A-Za-z]|!\[CDATA\[|(script|pre|style|textarea)\b))/im

/** A line that may continue the block above it across a blank line: an
 *  indented one, a list item or a quote. */
const CONTINUES = /^(\s|[-*+](\s|$)|\d{1,9}[.)](\s|$)|>)/

/**
 * `text` cut into parts that render the same apart as together, or whole
 * when it cannot be cut safely. A cut falls only after a blank line, outside
 * a code fence, before a line at the left margin that starts a block of its
 * own, which ends any list or quote above it.
 */
export function markdownBlocks(text: string): string[] {
  if (WHOLE_ONLY.test(text)) return [text]
  const blocks: string[] = []
  let fence: string | undefined
  let start = 0
  let blank = false
  for (let at = 0; at < text.length;) {
    const end = text.indexOf('\n', at)
    const line = text.slice(at, end === -1 ? text.length : end)
    const marker = FENCE.exec(line)
    if (fence === undefined) {
      if (blank && at > start && line !== '' && !CONTINUES.test(line)) {
        blocks.push(text.slice(start, at))
        start = at
      }
      // A backtick fence's info string holds no backtick.
      if (marker && !(marker[1].startsWith('`') && marker[2].includes('`'))) fence = marker[1]
    } else if (marker && marker[1].startsWith(fence[0]) && marker[1].length >= fence.length && marker[2].trim() === '') {
      fence = undefined
    }
    blank = fence === undefined && line.trim() === ''
    at = end === -1 ? text.length : end + 1
  }
  blocks.push(text.slice(start))
  return blocks
}

/**
 * Memoized on the text so streaming chunks into the last message doesn't
 * re-parse every earlier one. A message still `streaming` is rendered a
 * block at a time (`markdownBlocks`), so each chunk re-parses only the block
 * it lands in; once whole it is parsed as one text.
 */
export const Markdown = memo(function Markdown({ children, streaming = false }: {
  children: string
  streaming?: boolean
}): ReactNode {
  if (streaming) return markdownBlocks(children).map((block, i) => <Markdown key={i}>{block}</Markdown>)
  return <ReactMarkdown remarkPlugins={PLUGINS} components={COMPONENTS}>{children}</ReactMarkdown>
})

/**
 * The ids `rehype-slug` gives headings carry GitHub's prefix, so a heading
 * named like an element of the app cannot clobber it.
 */
const HEADING_ID_PREFIX = 'user-content-'
const DOC_REHYPE = [[rehypeSlug, { prefix: HEADING_ID_PREFIX }] as [typeof rehypeSlug, { prefix: string }]]

/**
 * The id a `#fragment` link in a markdown file scrolls to. A fragment that
 * already has the prefix (remark gives a footnote's its own) keeps it, and
 * one with a malformed escape is matched as written.
 */
function fragmentId(fragment: string): string {
  let id = fragment
  try {
    id = decodeURIComponent(fragment)
  } catch {
    // Not percent-encoded after all.
  }
  return id.startsWith(HEADING_ID_PREFIX) ? id : HEADING_ID_PREFIX + id
}

/**
 * A link in a markdown file. One to a heading or footnote scrolls to it
 * (keeping its own `id`, which a footnote's back-reference targets), one to
 * a checkout file opens it (resolved from the file's folder), and anything
 * else opens in a new tab.
 */
function DocLink({ from, href, id, children }: {
  from: string
  href?: string
  id?: string
  children: ReactNode
}): ReactNode {
  const links = useContext(FileLinksContext)
  const label = <FileLinksContext.Provider value={null}>{children}</FileLinksContext.Provider>
  if (href?.startsWith('#')) {
    const target = fragmentId(href.slice(1))
    return (
      <a
        id={id}
        href={href}
        onClick={(e) => {
          e.preventDefault()
          const doc = e.currentTarget.closest('[data-markdown-document]')
          Array.from(doc?.querySelectorAll('[id]') ?? []).find((el) => el.id === target)?.scrollIntoView()
        }}
        className={LINK_CLASS}
      >
        {label}
      </a>
    )
  }
  const path = href === undefined ? null : linkedCheckoutPath(from, href)
  if (path === null) return <Link href={href}>{children}</Link>
  return links?.paths.has(path) ? <FileLink file={{ path }}>{label}</FileLink> : label
}

/**
 * An image in a markdown file. One in the checkout is inlined from it,
 * within its document's `budget`, else shows as its alt text; one elsewhere
 * stays a link, for the reason chat's images do.
 */
function DocImage({ workspaceId, from, budget, src, alt }: {
  workspaceId: string
  from: string
  budget: InlineBudget
  src?: string
  alt?: string
}): ReactNode {
  const path = src === undefined ? null : linkedCheckoutPath(from, src)
  const { data } = useQuery({
    queryKey: ['image-data', workspaceId, path],
    queryFn: () => imageDataUrl(workspaceId, path!, budget),
    enabled: path !== null,
  })
  if (path === null) return <Link href={src}>{alt || 'image'}</Link>
  return data ? <img src={data} alt={alt} /> : alt
}

/**
 * A markdown file rendered as a document, for the file pane's preview
 * (docs/file-editor.md, "Previews"). Raw HTML stays off as in chat, and
 * code blocks and inline code render as they do there.
 */
export function MarkdownDocument({ workspaceId, path, text, fontSize }: {
  workspaceId: string
  path: string
  text: string
  fontSize: number
}): JSX.Element {
  const links = useFileLinks(workspaceId)
  const [budget] = useState(() => new InlineBudget())
  const components = useMemo((): Components => ({
    pre: COMPONENTS.pre,
    code: COMPONENTS.code,
    a: ({ href, id, children }) => <DocLink from={path} href={href} id={id}>{children}</DocLink>,
    img: ({ src, alt }) => (
      <DocImage
        workspaceId={workspaceId}
        from={path}
        budget={budget}
        src={typeof src === 'string' ? src : undefined}
        alt={alt}
      />
    ),
  }), [workspaceId, path, budget])
  return (
    <FileLinksContext.Provider value={links}>
      <div
        data-markdown-document
        className="prose max-w-none prose-code:before:content-none prose-code:after:content-none"
        style={{ fontSize }}
      >
        <ReactMarkdown remarkPlugins={PLUGINS} rehypePlugins={DOC_REHYPE} components={components}>{text}</ReactMarkdown>
      </div>
    </FileLinksContext.Provider>
  )
}

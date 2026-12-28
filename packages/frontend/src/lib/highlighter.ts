/**
 * Syntax highlighting: `editorLanguage` gives a language to the CodeMirror
 * editors, and `highlightLine` uses it to split one line of source into
 * styled segments for the diff view.
 *
 * Segments carry `tok-*` class names whose colors are in index.css.
 * Highlighting is per line, so a multi-line construct (a block comment, a
 * template literal) is only partly recognized. That is acceptable for diffs,
 * which are partial fragments anyway.
 */

import { StreamLanguage, type Language, type StreamParser } from '@codemirror/language'
import { classHighlighter, highlightTree } from '@lezer/highlight'

// Full Lezer grammars, one dependency each.
import { javascriptLanguage, jsxLanguage, typescriptLanguage, tsxLanguage } from '@codemirror/lang-javascript'
import { jsonLanguage } from '@codemirror/lang-json'
import { cssLanguage } from '@codemirror/lang-css'
import { htmlLanguage } from '@codemirror/lang-html'
import { markdownLanguage } from '@codemirror/lang-markdown'
import { yamlLanguage } from '@codemirror/lang-yaml'
import { pythonLanguage } from '@codemirror/lang-python'

// Other languages use the legacy stream modes: less accurate, but no extra
// dependencies.
import { shell } from '@codemirror/legacy-modes/mode/shell'
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile'
import { go } from '@codemirror/legacy-modes/mode/go'
import { rust } from '@codemirror/legacy-modes/mode/rust'
import { ruby } from '@codemirror/legacy-modes/mode/ruby'
import { standardSQL } from '@codemirror/legacy-modes/mode/sql'
import { toml } from '@codemirror/legacy-modes/mode/toml'
import { c, cpp, java, csharp, kotlin, scala, objectiveC, dart } from '@codemirror/legacy-modes/mode/clike'
import { lua } from '@codemirror/legacy-modes/mode/lua'
import { swift } from '@codemirror/legacy-modes/mode/swift'
import { perl } from '@codemirror/legacy-modes/mode/perl'
import { xml } from '@codemirror/legacy-modes/mode/xml'
import type { HighlightLanguage } from '#lib/highlight'

export interface HighlightSegment {
  text: string
  /** Space-separated `tok-*` class names, or '' for unstyled text. */
  className: string
}

/** Longer lines (e.g. minified bundles) are rendered as plain text. */
const MAX_HIGHLIGHT_LEN = 5000

function stream<S>(mode: StreamParser<S>): Language {
  return StreamLanguage.define(mode)
}

function buildLanguage(language: HighlightLanguage): Language {
  switch (language) {
    case 'js': return javascriptLanguage
    case 'jsx': return jsxLanguage
    case 'ts': return typescriptLanguage
    case 'tsx': return tsxLanguage
    case 'json': return jsonLanguage
    case 'css': return cssLanguage
    case 'html': return htmlLanguage
    case 'md': return markdownLanguage
    case 'yaml': return yamlLanguage
    case 'python': return pythonLanguage
    case 'shell': return stream(shell)
    case 'dockerfile': return stream(dockerFile)
    case 'go': return stream(go)
    case 'rust': return stream(rust)
    case 'ruby': return stream(ruby)
    case 'sql': return stream(standardSQL)
    case 'toml': return stream(toml)
    case 'c': return stream(c)
    case 'cpp': return stream(cpp)
    case 'java': return stream(java)
    case 'csharp': return stream(csharp)
    case 'kotlin': return stream(kotlin)
    case 'scala': return stream(scala)
    case 'objc': return stream(objectiveC)
    case 'dart': return stream(dart)
    case 'lua': return stream(lua)
    case 'swift': return stream(swift)
    case 'perl': return stream(perl)
    case 'xml': return stream(xml)
  }
}

// Languages are stateless and reusable; build each at most once.
const languages = new Map<HighlightLanguage, Language>()

/** The CodeMirror language used by both the editors and the diff view. */
export function editorLanguage(language: HighlightLanguage): Language {
  let built = languages.get(language)
  if (!built) {
    built = buildLanguage(language)
    languages.set(language, built)
  }
  return built
}

/**
 * Tokenize one line of source into styled segments that concatenate back to
 * the exact input. An empty line yields no segments.
 */
export function highlightLine(text: string, language: HighlightLanguage): HighlightSegment[] {
  if (text === '') return []
  if (text.length > MAX_HIGHLIGHT_LEN) return [{ text, className: '' }]
  const tree = editorLanguage(language).parser.parse(text)
  const segments: HighlightSegment[] = []
  let pos = 0
  highlightTree(tree, classHighlighter, (from, to, className) => {
    if (from > pos) segments.push({ text: text.slice(pos, from), className: '' })
    segments.push({ text: text.slice(from, to), className })
    pos = to
  })
  if (pos < text.length) segments.push({ text: text.slice(pos), className: '' })
  return segments
}

/**
 * Which language a file path or markdown fence names. The grammars are in
 * `#lib/highlighter`, which loads after the first view.
 */

export type HighlightLanguage =
  | 'js' | 'jsx' | 'ts' | 'tsx' | 'json' | 'css' | 'html' | 'md' | 'yaml' | 'python'
  | 'shell' | 'dockerfile' | 'go' | 'rust' | 'ruby' | 'sql' | 'toml'
  | 'c' | 'cpp' | 'java' | 'csharp' | 'kotlin' | 'scala' | 'objc' | 'dart'
  | 'lua' | 'swift' | 'perl' | 'xml'

/**
 * A lookup table with no prototype. Keys come from untrusted input (diff
 * paths, agent-written fences), and on a plain object `constructor` or
 * `__proto__` would return something that isn't a language.
 */
type LangTable = Record<string, HighlightLanguage>
function langTable(entries: LangTable): LangTable {
  return Object.assign(Object.create(null) as LangTable, entries)
}

/** File extensions (lowercased, no dot) → language. */
const EXT_TO_LANG: LangTable = langTable({
  js: 'js', mjs: 'js', cjs: 'js',
  jsx: 'jsx',
  ts: 'ts', mts: 'ts', cts: 'ts',
  tsx: 'tsx',
  json: 'json', jsonc: 'json', json5: 'json',
  css: 'css', scss: 'css', less: 'css', sass: 'css',
  html: 'html', htm: 'html', xhtml: 'html',
  md: 'md', markdown: 'md', mdx: 'md',
  yaml: 'yaml', yml: 'yaml',
  py: 'python', pyi: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell',
  go: 'go',
  rs: 'rust',
  rb: 'ruby',
  sql: 'sql',
  toml: 'toml',
  c: 'c', h: 'c',
  cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  java: 'java',
  cs: 'csharp',
  kt: 'kotlin', kts: 'kotlin',
  scala: 'scala', sc: 'scala',
  m: 'objc', mm: 'objc',
  dart: 'dart',
  lua: 'lua',
  swift: 'swift',
  pl: 'perl', pm: 'perl',
  xml: 'xml', svg: 'xml',
})

/** Whole-filename matches for extension-less or dot-prefixed files. */
const FILENAME_TO_LANG: LangTable = langTable({
  '.bashrc': 'shell', '.bash_profile': 'shell', '.profile': 'shell',
  '.zshrc': 'shell', '.zprofile': 'shell',
})

/** Read a table, returning null for keys it doesn't define. */
function lookup(table: LangTable, key: string): HighlightLanguage | null {
  return Object.hasOwn(table, key) ? table[key] : null
}

/**
 * Pick a highlight language from a file path's basename, or null when
 * unrecognized (the caller renders plain text).
 */
export function languageForPath(path: string): HighlightLanguage | null {
  const base = path.slice(path.lastIndexOf('/') + 1).toLowerCase()
  // `Dockerfile`, `Dockerfile.tools`, `foo.dockerfile` all mean dockerfile.
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile')) return 'dockerfile'
  const byName = lookup(FILENAME_TO_LANG, base)
  if (byName) return byName
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return null // no extension, or a dotfile like `.gitignore`
  return lookup(EXT_TO_LANG, base.slice(dot + 1))
}

/**
 * Fence names that aren't file extensions (```python, ```bash). Extensions
 * fall through to `EXT_TO_LANG`.
 */
const FENCE_TO_LANG: LangTable = langTable({
  javascript: 'js', typescript: 'ts', node: 'js',
  python: 'python', python3: 'python',
  bash: 'shell', shell: 'shell', console: 'shell', sh: 'shell', zsh: 'shell', terminal: 'shell',
  golang: 'go',
  rust: 'rust',
  ruby: 'ruby',
  csharp: 'csharp', 'c#': 'csharp',
  kotlin: 'kotlin',
  perl: 'perl',
  dockerfile: 'dockerfile', docker: 'dockerfile',
  'c++': 'cpp',
  'objective-c': 'objc',
  markdown: 'md',
})

/**
 * Pick a highlight language from a markdown fence's info string (the `ts` in
 * ```ts), or null for a bare fence or an unknown name such as ```text.
 */
export function languageForFence(info: string): HighlightLanguage | null {
  const name = info.trim().toLowerCase().split(/[\s,{]/)[0]
  if (name === '') return null
  return lookup(FENCE_TO_LANG, name) ?? lookup(EXT_TO_LANG, name)
}

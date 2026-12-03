/**
 * Write `dist/openapi.json`, an OpenAPI 3.1 description of the server's
 * HTTP API, so a client in another language can generate typed models and
 * calls (docs/remote-hosting.md "Typed clients").
 *
 * Run with:  pnpm gen:openapi [out.json]   (`pnpm publish` runs it, so each
 * release carries its own; `pnpm lint` runs it with `--check`, which writes
 * nothing, so a route that breaks it fails where it is made)
 *
 * Nothing is declared twice. The server's Hono `AppType` already holds,
 * for every route, the request its validators accept and the response its
 * handler passes to `c.json`, so the TypeScript checker reads those types
 * and this converts them to JSON Schema. Hono's response types are
 * anonymous, so a schema equal to one of `@yaac/shared/types`' named
 * types, converted the same way, is replaced by a reference to it under
 * that name.
 *
 * It fails if the server registers a route the document leaves out, other
 * than `UNDESCRIBED`.
 */
import fs from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import { buildApp } from '@yaac/server/main/server'

const repoRoot = path.resolve(import.meta.dirname, '..')
const serverEntry = path.join(repoRoot, 'packages/server/src/main/server.ts')
const sharedTypes = path.join(repoRoot, 'packages/shared/src/types.ts')
/** A file the program reads from memory: one `JSONParsed<T>` per named type. */
const namesEntry = path.join(repoRoot, 'packages/server/src/__openapi_names__.ts')

/**
 * Routes left out of the document: yaac-mama's RPC, which only a workspace
 * calls, and the git smart-HTTP protocol that git itself speaks.
 */
const UNDESCRIBED = new Set([
  'POST /api/workspace/mama',
  ...['/api/workspace/git/{repo}', '/api/project/{projectId}/git', '/api/repo/{repoId}/git'].flatMap((base) => [
    `GET ${base}/info/refs`,
    `POST ${base}/git-upload-pack`,
    `POST ${base}/git-receive-pack`,
  ]),
])

/**
 * Routes that answer a stream of JSON lines as they provision
 * (`#routes/provisioned-stream`). Their handlers return a bare `Response`,
 * which carries no type to read.
 */
const NDJSON = new Set([
  'POST /api/workspace/create',
  'POST /api/workspace/rerun',
  'POST /api/workspace/restart',
])

type JsonSchema = Record<string, unknown>
interface Operation {
  operationId: string
  parameters?: unknown[]
  requestBody?: unknown
  responses: Record<string, unknown>
}

/** Every exported, non-generic interface and type alias in the shared types. */
function sharedTypeNames(): string[] {
  const sf = ts.createSourceFile(sharedTypes, fs.readFileSync(sharedTypes, 'utf8'), ts.ScriptTarget.Latest)
  return sf.statements
    .filter((st) => ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st))
    .filter((st) => st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) && !st.typeParameters)
    .map((st) => st.name.text)
}

function namesSource(): string {
  return [
    `import type { JSONParsed } from 'hono/utils/types'`,
    `import type * as T from '@yaac/shared/types'`,
    `import type { ServerErrorBody } from '@yaac/shared/errors'`,
    'export type Named = {',
    ...sharedTypeNames().map((n) => `  ${n}: JSONParsed<T.${n}>`),
    '  ServerErrorBody: ServerErrorBody',
    '}',
  ].join('\n')
}

function loadProgram(): ts.Program {
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(repoRoot, 'tsconfig.json'), {}, {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')) },
  })
  if (!parsed) throw new Error('could not read tsconfig.json')
  const host = ts.createCompilerHost(parsed.options)
  const text = namesSource()
  const base = { fileExists: host.fileExists.bind(host), readFile: host.readFile.bind(host), getSourceFile: host.getSourceFile.bind(host) }
  host.fileExists = (f) => f === namesEntry || base.fileExists(f)
  host.readFile = (f) => (f === namesEntry ? text : base.readFile(f))
  host.getSourceFile = (f, ...rest) => (f === namesEntry ? ts.createSourceFile(f, text, ts.ScriptTarget.Latest) : base.getSourceFile(f, ...rest))
  return ts.createProgram([serverEntry, namesEntry], parsed.options, host)
}

/** Converts resolved checker types to JSON Schema (2020-12, as OpenAPI 3.1 uses). */
function schemaConverter(checker: ts.TypeChecker): (t: ts.Type) => JsonSchema {
  const inProgress = new Set<ts.Type>()
  // What JSON cannot carry, so a property of this type is never sent.
  const absent = ts.TypeFlags.Undefined | ts.TypeFlags.Void | ts.TypeFlags.ESSymbolLike

  const convert = (t: ts.Type): JsonSchema => {
    const f = t.flags
    if (f & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return {}
    if (f & (ts.TypeFlags.Never | absent)) return { not: {} }
    if (f & ts.TypeFlags.Null) return { type: 'null' }
    if (t.isStringLiteral()) return { type: 'string', const: t.value }
    if (t.isNumberLiteral()) return { type: 'number', const: t.value }
    if (f & ts.TypeFlags.BooleanLiteral) return { type: 'boolean', const: checker.typeToString(t) === 'true' }
    if (f & (ts.TypeFlags.String | ts.TypeFlags.TemplateLiteral)) return { type: 'string' }
    if (f & ts.TypeFlags.Number) return { type: 'number' }
    if (f & ts.TypeFlags.Boolean) return { type: 'boolean' }
    if (f & ts.TypeFlags.NonPrimitive) return { type: 'object' }
    if (t.isUnion()) return union(t.types.filter((p) => !(p.flags & absent)))
    // The checker merges an intersection's properties, so one object says
    // it; an `allOf` of objects would need every member to allow the
    // others' fields.
    if (t.isIntersection()) return t.types.every((m) => m.flags & ts.TypeFlags.Object) ? object(t) : { allOf: t.types.map(convert) }
    if (checker.isArrayType(t)) return { type: 'array', items: convert(checker.getTypeArguments(t as ts.TypeReference)[0]) }
    if (checker.isTupleType(t)) {
      const items = checker.getTypeArguments(t as ts.TypeReference)
      return { type: 'array', prefixItems: items.map(convert), minItems: items.length, maxItems: items.length }
    }
    if (f & ts.TypeFlags.Object) return object(t)
    throw new Error(`no JSON Schema for ${checker.typeToString(t)}`)
  }

  /** `true | false` is how the checker spells `boolean` inside a union. */
  const union = (parts: ts.Type[]): JsonSchema => {
    const bools = parts.filter((p) => p.flags & ts.TypeFlags.BooleanLiteral)
    const schemas = parts.filter((p) => !(p.flags & ts.TypeFlags.BooleanLiteral)).map(convert)
    schemas.push(...(bools.length === 2 ? [{ type: 'boolean' }] : bools.map(convert)))
    if (schemas.length === 1) return schemas[0]
    if (schemas.every((s) => s.type === 'string' && 'const' in s)) return { type: 'string', enum: schemas.map((s) => s.const) }
    return { anyOf: schemas }
  }

  const object = (t: ts.Type): JsonSchema => {
    if (inProgress.has(t)) throw new Error(`recursive type ${checker.typeToString(t)} needs a named component`)
    inProgress.add(t)
    const properties: Record<string, JsonSchema> = {}
    const required: string[] = []
    for (const p of checker.getPropertiesOfType(t)) {
      const pt = checker.getTypeOfSymbol(p)
      if (pt.getCallSignatures().length) continue
      properties[p.name] = convert(pt)
      const optional = p.flags & ts.SymbolFlags.Optional || (pt.isUnion() && pt.types.some((x) => x.flags & ts.TypeFlags.Undefined))
      if (!optional) required.push(p.name)
    }
    const index = checker.getIndexInfoOfType(t, ts.IndexKind.String)
    inProgress.delete(t)
    // Open unless indexed, so a field the server adds later does not make
    // an older client reject the response.
    return {
      type: 'object',
      properties,
      ...(required.length ? { required } : {}),
      ...(index ? { additionalProperties: convert(index.type) } : {}),
    }
  }

  return convert
}

/** Stable text of a schema, so equal shapes compare equal. */
function canon(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`
  if (!v || typeof v !== 'object') return JSON.stringify(v)
  const o = v as Record<string, unknown>
  return `{${Object.keys(o).sort().map((k) => {
    const val = k === 'required' && Array.isArray(o[k]) ? [...(o[k] as string[])].sort() : o[k]
    return `${JSON.stringify(k)}:${canon(val)}`
  }).join(',')}}`
}

/** Worth a name of its own: an object, or a union or enum of several values. */
function nameable(s: JsonSchema): boolean {
  return s.type === 'object' || Array.isArray(s.anyOf) || (Array.isArray(s.enum) && s.enum.length > 1)
}

/**
 * Replaces each subschema equal to a named type with a `$ref` to it, and
 * returns the components those refs reach, themselves referring to each
 * other the same way.
 */
function hoistNamed(paths: unknown, named: Map<string, JsonSchema>): { paths: unknown; schemas: Record<string, JsonSchema> } {
  const byShape = new Map<string, string>()
  for (const [name, s] of named) {
    if (!nameable(s)) continue
    const other = byShape.get(canon(s))
    if (other) throw new Error(`${other} and ${name} have the same shape, so a schema of it cannot be given one name`)
    byShape.set(canon(s), name)
  }
  // Every route's default response refers to the error body.
  const reached = new Set<string>(['ServerErrorBody'])
  const walk = (node: unknown, self?: string): unknown => {
    if (Array.isArray(node)) return node.map((n) => walk(n))
    if (!node || typeof node !== 'object') return node
    const name = byShape.get(canon(node))
    if (name && name !== self) {
      reached.add(name)
      return { $ref: `#/components/schemas/${name}` }
    }
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v)]))
  }
  const out = walk(paths)
  const schemas: Record<string, JsonSchema> = {}
  for (let pending = [...reached]; pending.length; pending = [...reached].filter((n) => !schemas[n])) {
    for (const name of pending) schemas[name] = walk(named.get(name), name) as JsonSchema
  }
  splitUnions(schemas)
  return { paths: out, schemas: Object.fromEntries(Object.entries(schemas).sort(([a], [b]) => a.localeCompare(b))) }
}

/**
 * Gives each inline object member of a named union a component of its own,
 * named by its `kind` or `type` tag when it has one (`Whoami_delegate`).
 * Generators name their classes after these, and openapi-python-client
 * drops a union member that itself holds an inline union.
 */
function splitUnions(schemas: Record<string, JsonSchema>): void {
  const pending = Object.keys(schemas)
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const members = schemas[name].anyOf as JsonSchema[] | undefined
    if (!members) continue
    schemas[name] = {
      ...schemas[name],
      anyOf: members.map((m, i) => {
        if (m.type !== 'object') return m
        const props = m.properties as Record<string, JsonSchema>
        const tag = (props.kind ?? props.type)?.const
        const member = `${name}_${typeof tag === 'string' ? tag.replace(/[^A-Za-z0-9]/g, '_') : i}`
        if (schemas[member]) throw new Error(`${member} names two schemas: ${name} has two members tagged ${String(tag)}, or a type already has that name`)
        schemas[member] = m
        pending.push(member)
        return { $ref: `#/components/schemas/${member}` }
      }),
    }
  }
}

function operationId(method: string, honoPath: string): string {
  const words = honoPath.split('/').filter(Boolean).map((w) => (w.startsWith(':') ? `by_${w.slice(1)}` : w))
  return [method, ...words].join('_').replace(/[^A-Za-z0-9_]/g, '_')
}

/** Reads every route's types off `AppType` into OpenAPI path items. */
function describeRoutes(checker: ts.TypeChecker, program: ts.Program, convert: (t: ts.Type) => JsonSchema): Record<string, Record<string, Operation>> {
  const exportOf = (file: string, name: string): ts.Symbol => {
    const mod = checker.getSymbolAtLocation(program.getSourceFile(file)!)!
    return checker.getExportsOfModule(mod).find((s) => s.name === name)!
  }
  const prop = (t: ts.Type, name: string): ts.Type | undefined => {
    const s = checker.getPropertyOfType(t, name)
    return s && checker.getTypeOfSymbol(s)
  }
  // `.route()` unions each mounted sub-app's schema into its parent's.
  const schema = checker.getTypeArguments(checker.getDeclaredTypeOfSymbol(exportOf(serverEntry, 'AppType')) as ts.TypeReference)[1]
  const paths: Record<string, Record<string, Operation>> = {}

  for (const pathSym of (schema.isUnion() ? schema.types : [schema]).flatMap((s) => checker.getPropertiesOfType(s))) {
    const oaPath = `/api${pathSym.name.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`
    for (const methodSym of checker.getPropertiesOfType(checker.getTypeOfSymbol(pathSym))) {
      const method = methodSym.name.replace(/^\$/, '')
      const route = `${method.toUpperCase()} ${oaPath}`
      if (UNDESCRIBED.has(route)) continue
      const endpoint = checker.getTypeOfSymbol(methodSym)
      const variants = endpoint.isUnion() ? endpoint.types : [endpoint]
      const responses: Record<string, { description: string; content: Record<string, { schema: JsonSchema }> }> = {}
      for (const v of variants) {
        const status = prop(v, 'status')!
        // A bare `c.json(x)` types its status as every contentful code,
        // which here means the success answer, 200.
        const codes = status.isNumberLiteral() ? [String(status.value)]
          : status.isUnion() && status.types.length <= 5 ? status.types.map((s) => String((s as ts.NumberLiteralType).value))
            : ['200']
        const [contentType, body] = responseBody(route, prop(v, 'outputFormat')!, () => convert(prop(v, 'output')!))
        for (const code of codes) {
          const slot = (responses[code] ??= { description: code, content: {} }).content
          if (code === '204') continue
          const prev = slot[contentType]?.schema
          slot[contentType] = { schema: prev ? { anyOf: [...((prev.anyOf as JsonSchema[] | undefined) ?? [prev]), body] } : body }
        }
      }
      for (const r of Object.values(responses)) if (!Object.keys(r.content).length) delete (r as { content?: unknown }).content
      responses.default = { description: 'error', content: { 'application/json': { schema: { $ref: '#/components/schemas/ServerErrorBody' } } } }

      const input = prop(variants[0], 'input')
      const parameters: { name: string; in: string; required: boolean; schema: JsonSchema }[] = []
      for (const where of ['param', 'query'] as const) {
        const it = input && prop(input, where)
        for (const p of it ? checker.getPropertiesOfType(it) : []) {
          parameters.push({ name: p.name, in: where === 'param' ? 'path' : 'query', required: where === 'param' || !(p.flags & ts.SymbolFlags.Optional), schema: convert(checker.getTypeOfSymbol(p)) })
        }
      }
      // A path parameter no validator names is still in the path.
      for (const [, name] of pathSym.name.matchAll(/:([A-Za-z0-9_]+)/g)) {
        if (!parameters.some((p) => p.name === name)) parameters.push({ name, in: 'path', required: true, schema: { type: 'string' } })
      }
      const op: Operation = { operationId: operationId(method, pathSym.name), responses }
      if (parameters.length) op.parameters = parameters
      const json = input && prop(input, 'json')
      if (json) op.requestBody = { required: true, content: { 'application/json': { schema: convert(json) } } }
      ;(paths[oaPath] ??= {})[method] = op
    }
  }
  return paths
}

/**
 * What a route answers. A handler returning a bare `Response` has no
 * literal format and no output type, so it must be one the tables above
 * name rather than be guessed at.
 */
function responseBody(route: string, format: ts.Type, output: () => JsonSchema): [string, JsonSchema] {
  if (!format.isStringLiteral()) {
    if (NDJSON.has(route)) return ['application/x-ndjson', { type: 'string' }]
    throw new Error(`${route} returns a bare Response, whose body has no type: list it in NDJSON or UNDESCRIBED, or answer with c.json`)
  }
  if (format.value === 'json') return ['application/json', output()]
  // `c.body` and `c.text` say nothing of their bytes, so a client takes
  // them as a file.
  return ['application/octet-stream', { type: 'string', format: 'binary' }]
}

function assertEveryRouteDescribed(paths: Record<string, Record<string, Operation>>): void {
  const described = new Set(Object.entries(paths).flatMap(([p, ops]) => Object.keys(ops).map((m) => `${m.toUpperCase()} ${p}`)))
  const missing = [...new Set((buildApp({ buildId: 'openapi' }).routes as { method: string; path: string }[])
    .filter((r) => r.method !== 'ALL' && r.path.startsWith('/api/'))
    .map((r) => `${r.method} ${r.path.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`))]
    .filter((r) => !described.has(r) && !UNDESCRIBED.has(r))
  if (missing.length) {
    throw new Error(`routes missing from the OpenAPI document (register them on apiRoutes' typed chain, or list them in UNDESCRIBED):\n  ${missing.join('\n  ')}`)
  }
}

function main(): void {
  const program = loadProgram()
  const checker = program.getTypeChecker()
  const convert = schemaConverter(checker)

  const paths = describeRoutes(checker, program, convert)
  assertEveryRouteDescribed(paths)

  const namesModule = checker.getSymbolAtLocation(program.getSourceFile(namesEntry)!)!
  const namedSym = checker.getExportsOfModule(namesModule).find((s) => s.name === 'Named')!
  const named = new Map(checker.getPropertiesOfType(checker.getDeclaredTypeOfSymbol(namedSym))
    .map((p) => [p.name, convert(checker.getTypeOfSymbol(p))] as const))
  const hoisted = hoistNamed(paths, named)

  const { version } = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8')) as { version: string }
  const doc = {
    openapi: '3.1.0',
    info: { title: 'yaac', version },
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer' } }, schemas: hoisted.schemas },
    paths: hoisted.paths,
  }
  if (process.argv[2] === '--check') return
  const outFile = process.argv[2] ?? path.join(repoRoot, 'dist/openapi.json')
  fs.mkdirSync(path.dirname(outFile), { recursive: true })
  fs.writeFileSync(outFile, JSON.stringify(doc))
  console.log(`wrote ${outFile}: ${described(paths)} operations, ${Object.keys(hoisted.schemas).length} named schemas`)
}

function described(paths: Record<string, Record<string, Operation>>): number {
  return Object.values(paths).reduce((n, ops) => n + Object.keys(ops).length, 0)
}

main()

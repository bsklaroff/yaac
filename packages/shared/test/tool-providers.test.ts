import { describe, it, expect } from 'vitest'
import {
  CUSTOM_PROVIDER,
  FALLBACK_MODELS,
  OMP_DEFAULT_PROVIDER,
  OMP_PROVIDERS,
  OPENCODE_DEFAULT_PROVIDER,
  OPENCODE_PROVIDERS,
  PI_DEFAULT_PROVIDER,
  PI_PROVIDERS,
  opencodeProviderInfo,
  parseOpencodeProvider,
  parsePiProvider,
  endpointEfforts,
  piProviderInfo,
  providerApiHost,
  type OpencodeProvider,
  type PiProvider,
  type ToolProviderInfo,
} from '@yaac/shared/tool-providers'
import { CLAUDE_MODELS, EFFORTS, MODEL_NAMES, MODELS_BY_PROVIDER } from '@yaac/shared/tool-providers.generated'

// Both registries are generated (scripts/gen-tool-providers.ts), bar the
// custom row, so these check invariants rather than a fixed list.
const REGISTRIES: Array<{ name: string; list: readonly ToolProviderInfo[]; defaultId: string; hasModel: boolean }> = [
  { name: 'opencode', list: OPENCODE_PROVIDERS, defaultId: OPENCODE_DEFAULT_PROVIDER, hasModel: false },
  { name: 'pi', list: PI_PROVIDERS, defaultId: PI_DEFAULT_PROVIDER, hasModel: true },
  { name: 'omp', list: OMP_PROVIDERS, defaultId: OMP_DEFAULT_PROVIDER, hasModel: true },
]

describe.each(REGISTRIES)('$name provider registry', ({ list, defaultId, hasModel }) => {
  it('is non-empty and includes the default provider', () => {
    expect(list.length).toBeGreaterThan(0)
    expect(list.some((p) => p.id === defaultId)).toBe(true)
  })

  it('has unique provider ids, so no generated one shadows the custom row', () => {
    const ids = list.map((p) => p.id)
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids[0]).toBe(CUSTOM_PROVIDER)
  })

  it('carries a non-empty label + env var and a bare host per generated provider', () => {
    for (const p of list.filter((row) => row.id !== CUSTOM_PROVIDER)) {
      expect(p.label.length).toBeGreaterThan(0)
      expect(p.envVar.length).toBeGreaterThan(0)
      // A bare hostname: no scheme, port or path.
      expect(p.apiHost).toMatch(/^[a-z0-9.-]+$/i)
      expect(p.apiHost).not.toMatch(/[/:]/)
    }
  })

  it(hasModel ? 'gives every generated provider a provider-prefixed default model' : 'omits default models', () => {
    for (const p of list.filter((row) => row.id !== CUSTOM_PROVIDER)) {
      const model = p.defaultModel
      if (hasModel) {
        expect(model).toBeDefined()
        // pi launches with `--model <provider>/<id>`, so the model must name
        // its own provider.
        expect(model?.startsWith(`${p.id}/`)).toBe(true)
      } else {
        expect(model).toBeUndefined()
      }
    }
  })
})

describe('parse*Provider', () => {
  it('accepts known providers verbatim', () => {
    expect(parsePiProvider('anthropic')).toBe('anthropic')
    expect(parseOpencodeProvider('openrouter')).toBe('openrouter')
    expect(parsePiProvider(CUSTOM_PROVIDER)).toBe(CUSTOM_PROVIDER)
    expect(parseOpencodeProvider(CUSTOM_PROVIDER)).toBe(CUSTOM_PROVIDER)
  })

  it('drops anything unrecognized, absent, or empty — never coerces', () => {
    // The provider decides where the key is sent, so a missing one is as
    // invalid as a wrong one; callers must decide.
    expect(parsePiProvider(undefined)).toBeUndefined()
    expect(parsePiProvider('')).toBeUndefined()
    expect(parseOpencodeProvider(undefined)).toBeUndefined()
    expect(parseOpencodeProvider('bogus')).toBeUndefined()
    expect(parsePiProvider('bogus')).toBeUndefined()
  })

  it('does not cross tools — neuralwatt is an opencode provider, not a pi one', () => {
    expect(parseOpencodeProvider('neuralwatt')).toBe('neuralwatt')
    expect(parsePiProvider('neuralwatt')).toBeUndefined()
  })
})

describe('provider info + host lookup', () => {
  it('returns the matching entry', () => {
    expect(piProviderInfo('anthropic').id).toBe('anthropic')
    expect(opencodeProviderInfo('openrouter').id).toBe('openrouter')
  })

  it('falls back to the default entry for a stale/unknown id', () => {
    expect(piProviderInfo('nope' as PiProvider).id).toBe(PI_DEFAULT_PROVIDER)
    expect(opencodeProviderInfo('nope' as OpencodeProvider).id).toBe(OPENCODE_DEFAULT_PROVIDER)
  })
})

// Pinned by hand because neither CLI is pinned in the tools image. A regen
// that drops one means the vendor retired it.
describe('FALLBACK_MODELS', () => {
  it('names a model the catalog still lists for each tool', () => {
    expect(MODELS_BY_PROVIDER['anthropic']).toContain(FALLBACK_MODELS.claude)
    expect(MODELS_BY_PROVIDER['openai']).toContain(FALLBACK_MODELS.codex)
  })
})

// The picker's order and dedup are baked in at generation time.
describe('MODELS_BY_PROVIDER', () => {
  it('drops a dated snapshot whose alias is listed', () => {
    for (const ids of Object.values(MODELS_BY_PROVIDER)) {
      const listed = new Set(ids)
      for (const id of ids) {
        const alias = /^(.+)-\d{8}$/.exec(id)?.[1]
        expect(alias !== undefined && listed.has(alias), id).toBe(false)
      }
    }
  })

  it('names models without the "(latest)" an alias carries upstream', () => {
    expect(MODEL_NAMES['anthropic']?.['claude-opus-5-5']).toBe('Claude Opus 5.5')
    for (const names of Object.values(MODEL_NAMES)) {
      for (const name of Object.values(names)) expect(name).not.toContain('(latest)')
    }
  })
})

// The effort table is read from each tool's own catalog
// (docs/effort-levels.md). These rows pin what the pinned tools say, so a
// regeneration that quietly loses a source fails here.
describe('effort table', () => {
  it("asks claude's levels and defaults of the pinned CLI", () => {
    expect(EFFORTS.claude['claude-opus-4-7']).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'xhigh' })
    expect(EFFORTS.claude['claude-opus-4-6']).toEqual({ levels: ['low', 'medium', 'high', 'max'], default: 'high' })
    // A default other than the API's `high`, so a probe that stops reading
    // the effort claude sends fails here.
    expect(EFFORTS.claude['claude-opus-5-6']).toEqual({ levels: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' })
    // A model Claude Code knows but offers no effort.
    expect(CLAUDE_MODELS).toContain('claude-haiku-4-5')
    expect(EFFORTS.claude['claude-haiku-4-5']).toBeUndefined()
  })

  it("reads codex's from its bundled catalog, not models.dev", () => {
    expect(EFFORTS.codex['gpt-5.5']?.levels).not.toContain('none')
    expect(EFFORTS.codex['gpt-6-sol']?.levels).toContain('ultra')
  })

  // opencode answers before it has loaded models.dev; a table generated
  // from that early answer would hold only its built-in provider.
  it("covers opencode's providers, not only its built-in one", () => {
    for (const id of ['anthropic/claude-opus-4-7', 'openrouter/anthropic/claude-opus-4.7', 'openrouter/openai/gpt-5.5']) {
      expect(EFFORTS.opencode[id]?.levels, id).toContain('high')
    }
    expect(Object.keys(EFFORTS.opencode).length).toBeGreaterThan(1000)
  })

  it('leads every opencode entry with its no-variant default', () => {
    for (const efforts of Object.values(EFFORTS.opencode)) {
      expect(efforts.levels[0]).toBe('default')
      expect(efforts.default).toBe('default')
    }
  })

  it('gives every model a default among its own levels', () => {
    for (const table of Object.values(EFFORTS)) {
      for (const efforts of Object.values(table)) expect(efforts.levels).toContain(efforts.default)
    }
  })

  it('offers only claude models the pinned claude knows, the fallback among them', () => {
    expect(CLAUDE_MODELS).toContain(FALLBACK_MODELS.claude)
    for (const id of Object.keys(EFFORTS.claude)) expect(CLAUDE_MODELS).toContain(id)
  })
})

describe('providerApiHost', () => {
  it('takes a generated provider\'s host, and a custom endpoint\'s own', () => {
    expect(providerApiHost(OPENCODE_PROVIDERS, 'anthropic', undefined)).toBe('api.anthropic.com')
    expect(providerApiHost(PI_PROVIDERS, CUSTOM_PROVIDER, { baseUrl: 'http://box.tail1234.ts.net:8080/v1' })).toBe('box.tail1234.ts.net')
  })

  it('has no host for an unknown provider or a custom one without an endpoint', () => {
    // No host means the proxy holds the key back rather than guessing.
    expect(providerApiHost(OPENCODE_PROVIDERS, 'bogus', undefined)).toBeUndefined()
    expect(providerApiHost(OPENCODE_PROVIDERS, undefined, undefined)).toBeUndefined()
    expect(providerApiHost(PI_PROVIDERS, CUSTOM_PROVIDER, undefined)).toBeUndefined()
  })
})

describe('endpointEfforts', () => {
  it('puts an endpoint model\'s levels in each tool\'s words, least first', () => {
    const model = { id: 'm', efforts: { levels: ['high' as const, 'none' as const, 'low' as const], default: 'none' as const } }
    expect(endpointEfforts('pi', model)).toEqual({ levels: ['off', 'low', 'high'], default: 'off' })
    expect(endpointEfforts('omp', model)).toEqual({ levels: ['off', 'low', 'high'], default: 'off' })
    expect(endpointEfforts('opencode', model)).toEqual({ levels: ['default', 'none', 'low', 'high'], default: 'none' })
    // omp can always turn thinking off; pi only where the model can.
    const always = { id: 'm', efforts: { levels: ['low' as const, 'max' as const], default: 'max' as const } }
    expect(endpointEfforts('omp', always)).toEqual({ levels: ['off', 'low', 'max'], default: 'max' })
    expect(endpointEfforts('pi', always)).toEqual({ levels: ['low', 'max'], default: 'max' })
    expect(endpointEfforts('pi', { id: 'plain' })).toBeUndefined()
  })
})

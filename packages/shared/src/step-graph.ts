/** Parsing a step graph (`./steps`), apart from it so the webapp, which
 *  leaves parsing to the server, carries no zod. */
import { z } from 'zod'
import { findCycle, isStepName, NAME_RULE, type StepGraph } from './steps'

/** Whether `name` may name a workflow in a need: a chosen name, or one the
 *  server mints for a workflow that has none (`_steps`, `_added-2`), whose
 *  leading `_` no chosen name can have (docs/workspace-steps.md). */
function isWorkflowName(name: string): boolean {
  return isStepName(name.startsWith('_') ? name.slice(1) : name)
}

const command = z.string({ error: 'must be a non-empty string' }).min(1, { error: 'must be a non-empty string' })

const stepSchema = z.object({
  run: z.union([command.transform((c) => [c]), z.array(command).min(1, { error: 'must list at least one command' })],
    { error: 'must be a command or a non-empty list of commands' }),
  needs: z.array(z.string({ error: 'must be a step name' }), { error: 'must be a list of step names' }).optional(),
  service: z.boolean({ error: 'must be a boolean' }).optional(),
  ready: command.optional(),
}).strict()

/**
 * Parse a step graph, throwing an `Error` that names the first problem. A
 * bare need names a step of the graph, or one of `existing` (`volume`, for a
 * site's release); `<workflow>.<step>` names a step of another workflow of
 * the same life, which only placing the graph in a life can check.
 */
export function parseStepGraph(raw: unknown, existing: ReadonlySet<string> = new Set()): StepGraph {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('steps must be an object of steps by name')
  }
  const graph: StepGraph = {}
  for (const [name, value] of Object.entries(raw)) {
    if (!isStepName(name)) throw new Error(`step "${name}": a name is ${NAME_RULE}`)
    const parsed = stepSchema.safeParse(value)
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const where = issue.path.length > 0 ? `.${issue.path.join('.')}` : ''
      throw new Error(`step "${name}"${where}: ${issue.message}`)
    }
    const { run, needs, service, ready } = parsed.data
    if (ready !== undefined && service !== true) throw new Error(`step "${name}": only a service has a ready check`)
    graph[name] = {
      run,
      ...(needs !== undefined && needs.length > 0 ? { needs: [...new Set(needs)] } : {}),
      ...(service === true ? { service: true } : {}),
      ...(ready !== undefined ? { ready } : {}),
    }
  }
  for (const [name, step] of Object.entries(graph)) {
    for (const need of step.needs ?? []) {
      if (need === name) throw new Error(`step "${name}" needs itself`)
      const [workflow, step, extra] = need.split('.')
      if (step !== undefined) {
        if (extra !== undefined || !isWorkflowName(workflow) || !isStepName(step)) {
          throw new Error(`step "${name}" needs "${need}", which is not a step name or <workflow>.<step>`)
        }
        continue
      }
      if (!(need in graph) && !existing.has(need)) throw new Error(`step "${name}" needs "${need}", which is not a step`)
    }
  }
  const cycle = findCycle(Object.fromEntries(Object.entries(graph).map(([n, s]) => [n, s.needs ?? []])))
  if (cycle !== undefined) throw new Error(`steps form a cycle: ${cycle.join(' -> ')}`)
  return graph
}

/**
 * When the page's load reached each step, in ms since it began, for
 * feedback reports and the filmstrip script (docs/first-load.md "Measuring
 * it"). On `window`, where index.html records the first step.
 */
export type Marks = Partial<Record<'script' | 'whoami' | 'snapshot' | 'reveal' | 'pane', number>>

export function bootMarks(): Marks {
  const w = window as unknown as { yaacMarks?: Marks }
  return (w.yaacMarks ??= {})
}

/** Record a step the first time the page reaches it. */
export function markBoot(step: keyof Marks): void {
  bootMarks()[step] ??= Math.round(performance.now())
}

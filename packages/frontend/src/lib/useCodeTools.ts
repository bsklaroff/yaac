import type * as CodeTools from '#lib/codeTools'
import { laterModule, useLater } from '#lib/later'

export const codeTools = laterModule(() => import('#lib/codeTools'))

/** The diff and highlighting functions, or undefined while their chunk
 *  loads: a code view draws plain text until then. */
export function useCodeTools(): typeof CodeTools | undefined {
  return useLater(codeTools).module
}

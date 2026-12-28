import { SearchQuery } from '@codemirror/search'
import { Text } from '@codemirror/state'
import { MAX_COUNTED, type Matches, type QuerySpec } from '#lib/matchCount'

/** Every match of `spec` in `doc`, up to `limit`. Uses CodeMirror's
 *  cursor so the count agrees with what the editor highlights. */
export function countMatches(doc: string, spec: QuerySpec, limit = MAX_COUNTED): Matches {
  const query = new SearchQuery(spec)
  const froms: number[] = []
  const tos: number[] = []
  if (query.valid) {
    const cursor = query.getCursor(Text.of(doc.split('\n')))
    for (let m = cursor.next(); !m.done && froms.length < limit; m = cursor.next()) {
      froms.push(m.value.from)
      tos.push(m.value.to)
    }
  }
  return { froms, tos, capped: froms.length === limit }
}

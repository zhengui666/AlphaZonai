import type {factorLibrary} from '../../src/factor-library.ts'

export type Factors = ReturnType<typeof factorLibrary>

export function lineage(factors: Factors, focus: string) {
  const byId = new Map(factors.map(f => [f.id, f]))
  const family = new Set([focus])
  for (const id of family) {
    const factor = byId.get(id)
    if (factor) for (const key of [...factor.parents, ...factor.children]) family.add(key)
  }
  const members = factors.filter(f => family.has(f.id)).sort((a,b) => a.generation - b.generation)
  const columns = [...Map.groupBy(members, f => f.generation).values()]
  const rows = Math.max(...columns.map(column => column.length))
  const nodes = new Map(columns.flatMap((column, x) => column.map((factor, i) =>
    [factor.id, {factor, x: x * 248, y: (i + (rows - column.length)/2) * 100}] as const)))
  return {nodes, width: columns.length * 248 - 48, height: rows * 100 - 16}
}

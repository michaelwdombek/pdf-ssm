export interface Source {
  id: number
  title: string
}

export type Group =
  | { kind: 'merge'; sources: Source[] }
  | { kind: 'split'; source: Source; from: number; to: number; part?: number; total?: number; batch?: string }

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function source(value: unknown): value is Source {
  return !!value && typeof value === 'object' && 'id' in value && positive(value.id)
    && 'title' in value && typeof value.title === 'string'
}

// Paperless fields can also be edited outside SignDesk.
export function readGroup(value: unknown, origin: unknown, title = ''): Group | undefined {
  if (typeof value === 'string') {
    try {
      const group = JSON.parse(value)
      if (group?.kind === 'merge' && Array.isArray(group.sources) && group.sources.length >= 2
        && group.sources.every(source)) return group
      if (group?.kind === 'split' && source(group.source) && positive(group.from) && positive(group.to)
        && group.from <= group.to && positive(group.part) && positive(group.total)
        && group.part <= group.total && typeof group.batch === 'string') return group
    } catch {
      // Fall back to the original history entry.
    }
  }

  if (typeof origin !== 'string') return
  const merge = /^Zusammengefügt aus (#\d+(?:, #\d+)+) von /.exec(origin)
  if (merge) {
    const sources = merge[1].split(', ').map(label => ({ id: Number(label.slice(1)), title: label }))
    if (sources.every(source)) return { kind: 'merge', sources }
  }
  const split = /^Seite (\d+)(?:-(\d+))? von #(\d+), aufgeteilt von /.exec(origin)
  if (split) {
    const from = Number(split[1])
    const to = Number(split[2] ?? split[1])
    const id = Number(split[3])
    if (positive(id) && positive(from) && positive(to) && from <= to) {
      const suffix = ` (${origin.split(' von #')[0]})`
      const original = title.endsWith(suffix) ? title.slice(0, -suffix.length) : ''
      return { kind: 'split', source: { id, title: original || `#${id}` }, from, to }
    }
  }
}

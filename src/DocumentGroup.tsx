import type { Doc, Group, Source } from './api'

type Split = Extract<Group, { kind: 'split' }>

// Keep the first hit's position in search results, but order its parts by page.
export function groupDocuments(documents: Doc[]) {
  const groups = new Map<string, Doc[]>()
  for (const doc of documents) {
    const group = doc.group
    const key = group?.kind === 'split' ? `split-${group.source.id}-${group.batch ?? 'legacy'}` : `doc-${doc.id}`
    const members = groups.get(key)
    if (members) members.push(doc)
    else groups.set(key, [doc])
  }
  const start = (doc: Doc) => doc.group?.kind === 'split' ? doc.group.from : 0
  return Array.from(groups, ([key, members]) => ({ key, members: members.sort((a, b) => start(a) - start(b)) }))
}

export function PartLabel({ group }: { group: Split }) {
  const pages = group.from === group.to ? `Seite ${group.from}` : `Seiten ${group.from}–${group.to}`
  return <span className="part-label">{group.part && `Teil ${group.part} von ${group.total} · `}{pages}</span>
}

export function SplitSource({ source }: { source: Source }) {
  return <div className="split-source">Aufgeteilt aus <a href={`#/${source.id}`}>{source.title}</a></div>
}

export function Originals({ sources }: { sources: Source[] }) {
  return (
    <details className="originals">
      <summary>Zusammengefügt aus {sources.length} Originalen</summary>
      <ol>
        {sources.map(({ id, title }) => (
          <li key={id}>
            <a href={`#/${id}`}>
              <img src={`/api/documents/${id}/thumb`} alt="" loading="lazy" />
              <span>{title}</span>
            </a>
          </li>
        ))}
      </ol>
    </details>
  )
}

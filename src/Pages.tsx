import type * as pdfjs from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import { useEffect, useRef, useState, type ReactNode } from 'react'

function Page({ pdf, number, turn = 0, children }: { pdf: pdfjs.PDFDocumentProxy; number: number; turn?: number; children?: ReactNode }) {
  const box = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [ratio, setRatio] = useState(1.414)
  const [visible, setVisible] = useState(false)

  // Long documents: only draw pages that come into view
  useEffect(() => {
    const observer = new IntersectionObserver(entries => entries.some(entry => entry.isIntersecting) && setVisible(true), { rootMargin: '600px' })
    observer.observe(box.current!)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible) return
    let task: pdfjs.RenderTask | undefined
    let cancelled = false
    void (async () => {
      const page = await pdf.getPage(number)
      if (cancelled) return
      const rotation = (page.rotate + turn) % 360
      const size = page.getViewport({ scale: 1, rotation })
      setRatio(size.height / size.width)
      const width = Math.min(box.current!.clientWidth * (window.devicePixelRatio || 1), 2400)
      const viewport = page.getViewport({ scale: width / size.width, rotation })
      const target = canvas.current!
      target.width = Math.round(viewport.width)
      target.height = Math.round(viewport.height)
      task = page.render({ canvas: target, viewport })
      await task.promise.catch(() => undefined)
    })()
    return () => {
      cancelled = true
      task?.cancel()
    }
  }, [pdf, number, visible, turn])

  return (
    <div ref={box} className="page" data-page={number} style={{ aspectRatio: `1 / ${ratio}` }}>
      <canvas ref={canvas} aria-label={`Seite ${number}`} role="img" />
      {children}
    </div>
  )
}

export function Pages({ url, turns, title, onCount, overlay, between }: { url: string; turns?: number[]; title?: (page: number, count: number) => ReactNode; onCount?: (count: number) => void; overlay?: (page: number) => ReactNode; between?: (page: number) => ReactNode }) {
  const [pdf, setPdf] = useState<pdfjs.PDFDocumentProxy>()
  const [failed, setFailed] = useState(false)
  const counted = useRef(onCount)
  counted.current = onCount

  useEffect(() => {
    setFailed(false)
    let cancelled = false
    let task: pdfjs.PDFDocumentLoadingTask | undefined
    async function load() {
      const { getDocument, GlobalWorkerOptions } = await import('pdfjs-dist')
      if (cancelled) return
      GlobalWorkerOptions.workerSrc = workerUrl
      task = getDocument({ url })
      const document = await task.promise
      if (cancelled) return
      setPdf(document)
      counted.current?.(document.numPages)
    }
    load().catch(() => {
      if (!cancelled) setFailed(true)
    })
    return () => {
      cancelled = true
      setPdf(undefined)
      void task?.destroy()
    }
  }, [url])

  if (failed) return <p className="error">Die Vorschau kann nicht angezeigt werden.</p>
  if (!pdf) return <p className="muted">Vorschau wird geladen …</p>
  return (
    <div className="pages">
      {Array.from({ length: pdf.numPages }, (_, index) => index + 1).map(number => (
        <div key={number}>
          {number > 1 && between?.(number)}
          {title?.(number, pdf.numPages)}
          <Page pdf={pdf} number={number} turn={turns?.[number - 1]}>{overlay?.(number)}</Page>
        </div>
      ))}
    </div>
  )
}

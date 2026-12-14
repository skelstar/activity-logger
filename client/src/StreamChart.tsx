import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { nearestIndex } from './streams'
import { attachLongPress } from './longPress'

interface Props {
  title: string
  unit: string
  color: string
  xs: number[]                 // ascending x per sample
  ys: (number | null)[]        // null = gap in the line
  xDomain: [number, number]
  xTicks: number[]             // inside xDomain
  yTicks: number[]             // first and last define the y domain
  invertY?: boolean            // true: smaller values at the top (pace: faster is up)
  formatX: (x: number) => string
  formatY: (y: number) => string
  peak?: { index: number; label: string }   // a sample to mark and label, e.g. max HR
  band?: { from: number; to: number; label: string }   // a y range to shade, e.g. HR zone 2
  // x positions to mark with a hairline, e.g. lap starts; custom = added by the user, auto = a climb/descent turning point
  markers?: { x: number; custom?: boolean; auto?: boolean }[]
  span?: [number, number] | null   // an x range to shade, e.g. the selected lap
  // A grey silhouette behind the line, e.g. elevation, with no axis of its own:
  // lo sits at the bottom of the plot and hi at the top
  backdrop?: { ys: (number | null)[]; lo: number; hi: number } | null
  hoverIndex: number | null
  onHover: (i: number | null) => void
  // right-click, the menu key, or press-and-hold on a touch screen (touch: true) at a sample
  onMenu?: (i: number, clientX: number, clientY: number, touch?: boolean) => void
}

const HEIGHT = 170
const MARGIN = { top: 10, right: 12, bottom: 24, left: 44 }
// Extra room above the plot for a peak label, which sits near the top
const PEAK_HEADROOM = 16
const PEAK_LABEL_HALF = 40   // approx half a label's width, to keep it inside the chart

/**
 * One single-series line chart. Several share an x-axis and a hover index, so
 * the crosshair moves across all of them together.
 */
export function StreamChart(p: Props) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(0)
  const clipId = useId()

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => setWidth(Math.floor(e.contentRect.width)))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const M = p.peak ? { ...MARGIN, top: MARGIN.top + PEAK_HEADROOM } : MARGIN
  const height = HEIGHT + (p.peak ? PEAK_HEADROOM : 0)
  const plotW = Math.max(0, width - M.left - M.right)
  const plotH = height - M.top - M.bottom
  const [x0, x1] = p.xDomain
  const y0 = p.yTicks[0]
  const y1 = p.yTicks[p.yTicks.length - 1]
  const sx = (x: number) => M.left + ((x - x0) / (x1 - x0 || 1)) * plotW
  const sy = (y: number) => {
    const t = (y - y0) / (y1 - y0 || 1)
    return M.top + (p.invertY ? t : 1 - t) * plotH
  }

  // Average the samples falling in each pixel column, so a long activity
  // draws one point per pixel. A column with no values breaks the line.
  // colY keeps each column's plotted y, so the hover dot sits on the line.
  const { path, colY } = useMemo(() => {
    const colY = new Map<number, number>()
    if (!plotW) return { path: '', colY }
    let d = ''
    let pen = false
    let col = -1
    let sum = 0
    let n = 0
    const flush = () => {
      if (col < 0) return
      if (n === 0) { pen = false; return }
      const y = sy(sum / n)
      colY.set(col, y)
      d += `${pen ? 'L' : 'M'}${col},${y.toFixed(1)}`
      pen = true
    }
    for (let i = 0; i < p.xs.length; i++) {
      const c = Math.round(sx(p.xs[i]))
      if (c !== col) { flush(); col = c; sum = 0; n = 0 }
      const v = p.ys[i]
      if (v != null) { sum += v; n++ }
    }
    flush()
    return { path: d, colY }
    // sx/sy derive from these values
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.xs, p.ys, plotW, M.top, x0, x1, y0, y1, p.invertY])

  // The backdrop as a filled area, one point per pixel column like the line
  const backdropPath = useMemo(() => {
    const b = p.backdrop
    if (!b || !plotW) return ''
    const by = (v: number) => M.top + (1 - (v - b.lo) / (b.hi - b.lo || 1)) * plotH
    const bottom = M.top + plotH
    const pts: [number, number][] = []
    let col = -1
    let sum = 0
    let n = 0
    const flush = () => { if (col >= 0 && n) pts.push([col, by(sum / n)]) }
    for (let i = 0; i < p.xs.length; i++) {
      const c = Math.round(sx(p.xs[i]))
      if (c !== col) { flush(); col = c; sum = 0; n = 0 }
      const v = b.ys[i]
      if (v != null) { sum += v; n++ }
    }
    flush()
    if (pts.length < 2) return ''
    return `M${pts[0][0]},${bottom}` + pts.map(([x, y]) => `L${x},${y.toFixed(1)}`).join('') + `L${pts[pts.length - 1][0]},${bottom}Z`
    // sx derives from these values
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.backdrop, p.xs, plotW, plotH, M.top, x0, x1])

  const pointerToIndex = (clientX: number, target: Element) => {
    const rect = target.getBoundingClientRect()
    const x = x0 + ((clientX - rect.left - M.left) / (plotW || 1)) * (x1 - x0)
    return nearestIndex(p.xs, Math.min(x1, Math.max(x0, x)))
  }

  // Press-and-hold opens the menu on touch screens
  const longPressRef = useRef<(x: number, y: number) => void>(() => {})
  longPressRef.current = (x, y) => {
    const el = wrapRef.current
    if (!p.onMenu || !el) return
    const i = pointerToIndex(x, el)
    p.onHover(i)
    p.onMenu(i, x, y, true)
  }
  const hasMenu = !!p.onMenu
  useEffect(() => {
    const el = wrapRef.current
    if (!el || !hasMenu) return
    return attachLongPress(el, (x, y) => longPressRef.current(x, y))
  }, [hasMenu])

  const onKey = (e: React.KeyboardEvent) => {
    const n = p.xs.length
    const step = Math.max(1, Math.round(n / 100))
    const cur = p.hoverIndex ?? 0
    const next =
      e.key === 'ArrowRight' ? Math.min(n - 1, cur + step)
      : e.key === 'ArrowLeft' ? Math.max(0, cur - step)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? n - 1
      : null
    if (next != null) { e.preventDefault(); p.onHover(next) }
  }

  // The peak sits at the sample's true value, which can be a touch above the
  // line where the line averages several samples into one pixel.
  const peakValue = p.peak ? p.ys[p.peak.index] : null
  const peak = p.peak && peakValue != null && plotW > 0 && p.xs[p.peak.index] >= x0 && p.xs[p.peak.index] <= x1 ? (() => {
    const x = sx(p.xs[p.peak.index])
    const anchor: 'start' | 'middle' | 'end' =
      x - M.left < PEAK_LABEL_HALF ? 'start'
      : M.left + plotW - x < PEAK_LABEL_HALF ? 'end'
      : 'middle'
    return { x, y: sy(peakValue), anchor }
  })() : null

  // The band, clipped to the plot area
  const band = p.band && plotW > 0 ? (() => {
    const a = sy(p.band.from)
    const b = sy(p.band.to)
    const top = Math.max(M.top, Math.min(a, b))
    const bottom = Math.min(M.top + plotH, Math.max(a, b))
    return bottom > top ? { top, bottom } : null
  })() : null

  // The span, clipped to the plot area
  const span = p.span && plotW > 0 ? (() => {
    const left = Math.max(M.left, sx(Math.min(...p.span)))
    const right = Math.min(M.left + plotW, sx(Math.max(...p.span)))
    return right > left ? { left, right } : null
  })() : null

  // Zoomed in, the crosshair, markers and peak can fall outside the plot: leave them out
  const inX = (x: number) => x >= x0 && x <= x1
  const hx = p.hoverIndex != null && inX(p.xs[p.hoverIndex]) ? sx(p.xs[p.hoverIndex]) : null
  const hy = hx != null ? colY.get(Math.round(hx)) : undefined
  const inPlot = hy != null && hy >= M.top && hy <= M.top + plotH

  return (
    <figure className="chart">
      <figcaption className="chart-title">
        <span className="chart-key" style={{ background: p.color }} />
        {p.title} <span className="chart-unit">({p.unit})</span>
      </figcaption>
      <div ref={wrapRef} className="chart-wrap">
        {width > 0 && (
          <svg
            width={width}
            height={height}
            className="chart-svg"
            tabIndex={0}
            role="img"
            aria-label={`${p.title} line chart.${p.peak ? ` ${p.peak.label}.` : ''}${p.band ? ` Shaded band: ${p.band.label}.` : ''} Use the arrow keys to read values${p.onMenu ? ', and S or the menu key to add a split' : ''}.`}
            onPointerMove={e => p.onHover(pointerToIndex(e.clientX, e.currentTarget))}
            onPointerDown={e => p.onHover(pointerToIndex(e.clientX, e.currentTarget))}
            onPointerLeave={e => { if (e.pointerType === 'mouse') p.onHover(null) }}
            onKeyDown={onKey}
            onBlur={() => p.onHover(null)}
            onContextMenu={p.onMenu && (e => {
              e.preventDefault()
              // The keyboard's menu key fires this with no pointer position: use the crosshair
              const fromKeyboard = e.clientX === 0 && e.clientY === 0
              const i = fromKeyboard ? p.hoverIndex : pointerToIndex(e.clientX, e.currentTarget)
              if (i == null) return
              const rect = e.currentTarget.getBoundingClientRect()
              p.onMenu!(i, fromKeyboard ? rect.left + sx(p.xs[i]) : e.clientX, fromKeyboard ? rect.top + M.top : e.clientY)
            })}
          >
            <defs>
              <clipPath id={clipId}>
                <rect x={M.left} y={M.top - 1} width={plotW} height={plotH + 2} />
              </clipPath>
            </defs>

            {backdropPath && <path className="chart-backdrop" d={backdropPath} clipPath={`url(#${clipId})`} />}

            {span && (
              <rect className="chart-span" x={span.left} y={M.top} width={span.right - span.left} height={plotH} />
            )}

            {p.yTicks.map(t => (
              <g key={`y${t}`}>
                <line className="chart-grid" x1={M.left} x2={M.left + plotW} y1={sy(t)} y2={sy(t)} />
                <text className="chart-tick" x={M.left - 6} y={sy(t)} dy="0.32em" textAnchor="end">
                  {p.formatY(t)}
                </text>
              </g>
            ))}
            {p.xTicks.map(t => (
              <text key={`x${t}`} className="chart-tick" x={sx(t)} y={height - 6} textAnchor="middle">
                {p.formatX(t)}
              </text>
            ))}

            {band && (
              <g aria-hidden="true">
                <rect x={M.left} y={band.top} width={plotW} height={band.bottom - band.top}
                  fill={p.color} fillOpacity={0.12} />
                <text className="chart-band-label" x={M.left + plotW - 6} y={band.top + 12} textAnchor="end">
                  {p.band!.label}
                </text>
              </g>
            )}

            {p.markers?.filter(m => inX(m.x)).map(m => (
              <line key={`m${m.x}`} className={`chart-marker ${m.custom ? 'is-custom' : m.auto ? 'is-auto' : ''}`}
                x1={sx(m.x)} x2={sx(m.x)} y1={M.top} y2={M.top + plotH} />
            ))}

            <path d={path} fill="none" stroke={p.color} strokeWidth={2}
              strokeLinejoin="round" strokeLinecap="round" clipPath={`url(#${clipId})`} />

            {hx != null && (
              <>
                <line className="chart-crosshair" x1={hx} x2={hx} y1={M.top} y2={M.top + plotH} />
                {inPlot && (
                  <circle cx={hx} cy={hy} r={4} fill={p.color} stroke="#fff" strokeWidth={2} />
                )}
              </>
            )}
            {peak && (
              <g aria-hidden="true">
                <circle cx={peak.x} cy={peak.y} r={4} fill={p.color} stroke="#fff" strokeWidth={2} />
                <text className="chart-peak-label" x={peak.x} y={peak.y - 9} textAnchor={peak.anchor}>
                  {p.peak!.label}
                </text>
              </g>
            )}
          </svg>
        )}
      </div>
    </figure>
  )
}

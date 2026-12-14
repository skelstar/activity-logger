import { useEffect, useRef } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { attachLongPress } from './longPress'

interface Props {
  latlng: [number, number][]
  hoverIndex: number | null    // sample index from the charts' crosshair
  expanded: boolean            // the map is in its larger, full-width size
  onToggleExpanded: () => void
  highlight?: [number, number] | null   // sample index range to draw over the route, e.g. the selected lap
  fitRange?: [number, number] | null    // sample index range to zoom to; null fits the whole route
  /**
   * Right-click (long-press on touch) near the route. passes: the closest sample on each
   * pass of the route through that spot, in time order. isNear: whether a sample is close
   * enough to the click to count as clicked.
   */
  onMenu?: (passes: number[], clientX: number, clientY: number, isNear: (i: number) => boolean, touch?: boolean) => void
}

// How close to the route a right-click must be, in pixels; a finger gets more room
const PICK_RADIUS = 16
const TOUCH_PICK_RADIUS = 28
// Samples this far apart in a run of nearby points count as separate passes
const PASS_GAP = 5

const ROUTE_COLOR = '#fc4c02'
const INK = '#1a0f0a'
// The highlighted stretch: a dark blue that stands apart from the orange route
// and the topo map's colours
const HIGHLIGHT_COLOR = '#1e3a8a'
const FIT_PADDING: L.PointExpression = [24, 24]
// Zooming to a short lap shouldn't go all the way in
const FIT_MAX_ZOOM = 16

/** The activity's GPS track on an OpenTopoMap base, with a marker that follows the charts' crosshair. */
export function RouteMap({ latlng, hoverIndex, expanded, onToggleExpanded, highlight, fitRange, onMenu }: Props) {
  const elRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const routeRef = useRef<L.LayerGroup | null>(null)
  const hoverRef = useRef<L.CircleMarker | null>(null)
  const highlightRef = useRef<L.Polyline | null>(null)
  const boundsRef = useRef<L.LatLngBounds | null>(null)
  // What the view is fitted to: the selected stretch, or else the whole route
  const fitRef = useRef<L.LatLngBounds | null>(null)
  const fitView = (animate: boolean) => {
    const map = mapRef.current
    const bounds = fitRef.current ?? boundsRef.current
    if (map && bounds) map.fitBounds(bounds, { padding: FIT_PADDING, maxZoom: FIT_MAX_ZOOM, animate })
  }

  // Create the map once
  useEffect(() => {
    if (!elRef.current) return
    const map = L.map(elRef.current, { scrollWheelZoom: false })
    // OpenTopoMap: contours and hill shading, suited to trail runs. Its servers only go to zoom 17.
    L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17,
      attribution: 'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, SRTM | '
        + 'Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> '
        + '(<a href="https://creativecommons.org/licenses/by-sa/3.0/">CC-BY-SA</a>)',
    }).addTo(map)
    routeRef.current = L.layerGroup().addTo(map)
    mapRef.current = map

    // Leaflet measures its container once; re-measure when the layout changes
    const ro = new ResizeObserver(() => map.invalidateSize())
    ro.observe(elRef.current)
    return () => {
      ro.disconnect()
      map.remove()
      mapRef.current = null
      hoverRef.current = null
      highlightRef.current = null
    }
  }, [])

  // Draw the route and fit the view whenever the activity changes
  useEffect(() => {
    const map = mapRef.current
    const group = routeRef.current
    if (!map || !group || latlng.length < 2) return
    group.clearLayers()
    // A white casing under the route lifts it off the topo map's orange and yellow roads
    L.polyline(latlng, { color: '#fff', weight: 7, opacity: 0.9, interactive: false }).addTo(group)
    const line = L.polyline(latlng, { color: ROUTE_COLOR, weight: 4, opacity: 1 }).addTo(group)
    L.circleMarker(latlng[0], { radius: 6, color: INK, weight: 2, fillColor: '#fff', fillOpacity: 1 })
      .bindTooltip('Start').addTo(group)
    L.circleMarker(latlng[latlng.length - 1], { radius: 6, color: '#fff', weight: 2, fillColor: INK, fillOpacity: 1 })
      .bindTooltip('Finish').addTo(group)
    boundsRef.current = line.getBounds()
    fitRef.current = null
    map.fitBounds(boundsRef.current, { padding: [16, 16] })
  }, [latlng])

  // Zoom to the selected stretch, or back out to the whole route
  const [fitFrom, fitTo] = fitRange ?? [-1, -1]
  const fittedOnce = useRef(false)
  useEffect(() => {
    const points = fitFrom >= 0 ? latlng.slice(fitFrom, fitTo + 1) : []
    fitRef.current = points.length > 1 ? L.latLngBounds(points) : null
    // The route effect has already fitted the whole route on first draw
    if (!fittedOnce.current && !fitRef.current) { fittedOnce.current = true; return }
    fittedOnce.current = true
    fitView(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fitFrom, fitTo, latlng])

  // Re-fit the route when the map changes size, once the new layout is in place
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const map = mapRef.current
      if (!map || !boundsRef.current) return
      map.invalidateSize()
      fitView(false)
    })
    return () => cancelAnimationFrame(frame)
  }, [expanded])

  // Right-click near the route: find each pass of the route through that spot
  const onMenuRef = useRef(onMenu)
  onMenuRef.current = onMenu
  useEffect(() => {
    const map = mapRef.current
    const el = elRef.current
    if (!map || !el) return
    const pick = (click: L.Point, clientX: number, clientY: number, touch: boolean) => {
      const handler = onMenuRef.current
      if (!handler) return
      const radius = touch ? TOUCH_PICK_RADIUS : PICK_RADIUS
      const distTo = (i: number) => map.latLngToContainerPoint(latlng[i]).distanceTo(click)
      const near: { i: number; d: number }[] = []
      for (let i = 0; i < latlng.length; i++) {
        const d = distTo(i)
        if (d <= radius) near.push({ i, d })
      }
      if (!near.length) return
      // Group consecutive nearby samples into passes, keeping the closest of each
      const passes: number[] = []
      let best = near[0]
      for (let k = 1; k <= near.length; k++) {
        const cur = near[k]
        if (!cur || cur.i - near[k - 1].i > PASS_GAP) {
          passes.push(best.i)
          if (cur) best = cur
        } else if (cur.d < best.d) {
          best = cur
        }
      }
      handler(passes, clientX, clientY, i => i < latlng.length && distTo(i) <= radius, touch)
    }
    // Mouse: Leaflet's right-click. Touch: press-and-hold, timed by attachLongPress,
    // which also stops Leaflet's own (Safari-only) long-press from firing as well
    const onContext = (e: L.LeafletMouseEvent) => {
      e.originalEvent.preventDefault()
      pick(e.containerPoint, e.originalEvent.clientX, e.originalEvent.clientY, false)
    }
    map.on('contextmenu', onContext)
    const detach = attachLongPress(el, (x, y) => {
      const rect = el.getBoundingClientRect()
      pick(L.point(x - rect.left, y - rect.top), x, y, true)
    })
    return () => {
      map.off('contextmenu', onContext)
      detach()
    }
  }, [latlng])

  // Draw the highlighted stretch over the route, under the hover marker
  const [hiFrom, hiTo] = highlight ?? [-1, -1]
  useEffect(() => {
    const map = mapRef.current
    highlightRef.current?.remove()
    highlightRef.current = null
    if (!map || hiFrom < 0) return
    const points = latlng.slice(hiFrom, hiTo + 1)
    if (points.length < 2) return
    highlightRef.current = L.polyline(points, { color: HIGHLIGHT_COLOR, weight: 5, opacity: 0.95, interactive: false }).addTo(map)
    hoverRef.current?.bringToFront()
  }, [hiFrom, hiTo, latlng])

  // Follow the crosshair
  useEffect(() => {
    const map = mapRef.current
    if (!map) return
    const point = hoverIndex != null ? latlng[hoverIndex] : undefined
    if (!point) {
      hoverRef.current?.remove()
      hoverRef.current = null
      return
    }
    if (!hoverRef.current) {
      hoverRef.current = L.circleMarker(point, {
        radius: 7, color: '#fff', weight: 2, fillColor: ROUTE_COLOR, fillOpacity: 1, interactive: false,
      }).addTo(map)
    } else {
      hoverRef.current.setLatLng(point)
    }
  }, [hoverIndex, latlng])

  const sizeLabel = expanded ? 'Shrink map' : 'Expand map'
  return (
    <div className="route-map-wrap">
      <div ref={elRef} className="route-map" role="img" aria-label="Map of the activity's route" />
      <button
        type="button"
        className="map-size-btn"
        onClick={onToggleExpanded}
        aria-label={sizeLabel}
        title={sizeLabel}
      >
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor"
          strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          {expanded
            // Arrows pointing in to the centre
            ? <path d="M6 2v4H2M10 2v4h4M6 14v-4H2M10 14v-4h4" />
            // Arrows pointing out to the corners
            : <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" />}
        </svg>
      </button>
    </div>
  )
}

import { useEffect, useRef } from 'react'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'

interface Props {
  latlng: [number, number][]
  hoverIndex: number | null    // sample index from the charts' crosshair
  expanded: boolean            // the map is in its larger, full-width size
  onToggleExpanded: () => void
  highlight?: [number, number] | null   // sample index range to draw over the route, e.g. the selected lap
}

const ROUTE_COLOR = '#fc4c02'
const INK = '#1a0f0a'

/** The activity's GPS track on an OpenTopoMap base, with a marker that follows the charts' crosshair. */
export function RouteMap({ latlng, hoverIndex, expanded, onToggleExpanded, highlight }: Props) {
  const elRef = useRef<HTMLDivElement>(null)
  const mapRef = useRef<L.Map | null>(null)
  const routeRef = useRef<L.LayerGroup | null>(null)
  const hoverRef = useRef<L.CircleMarker | null>(null)
  const highlightRef = useRef<L.Polyline | null>(null)
  const boundsRef = useRef<L.LatLngBounds | null>(null)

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
    map.fitBounds(boundsRef.current, { padding: [16, 16] })
  }, [latlng])

  // Re-fit the route when the map changes size, once the new layout is in place
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const map = mapRef.current
      if (!map || !boundsRef.current) return
      map.invalidateSize()
      map.fitBounds(boundsRef.current, { padding: [16, 16] })
    })
    return () => cancelAnimationFrame(frame)
  }, [expanded])

  // Draw the highlighted stretch over the route, under the hover marker
  const [hiFrom, hiTo] = highlight ?? [-1, -1]
  useEffect(() => {
    const map = mapRef.current
    highlightRef.current?.remove()
    highlightRef.current = null
    if (!map || hiFrom < 0) return
    const points = latlng.slice(hiFrom, hiTo + 1)
    if (points.length < 2) return
    highlightRef.current = L.polyline(points, { color: INK, weight: 5, opacity: 0.9, interactive: false }).addTo(map)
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

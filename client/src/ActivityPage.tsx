import { useEffect, useMemo, useRef, useState } from 'react'
import { StreamChart } from './StreamChart'
import { RouteMap } from './RouteMap'
import {
  DECIMAL_STEPS, PACE_STEPS, TIME_STEPS, Streams,
  SMOOTHING_WINDOW_SEC, formatDuration, formatKm, formatPace, niceTicks, paceSeries, quantile,
  rollingMean, segmentsAt, climbPivots, kmStarts, Segment,
} from './streams'
import { GAIT_WORDS, GaitSegment, gaitSegments, gaitTotals } from './gait'

// Series colors: slots 1 and 2 of the validated categorical palette.
const HR_COLOR = '#f47230'
const PACE_COLOR = '#257de0'

interface ActivitySummary {
  id: number
  name: string
  date: string
  type: string | null
}

type XMode = 'distance' | 'time'

// One lap from Strava; the indexes point into the streams
interface Lap {
  name: string
  startIndex: number
  endIndex: number
  distance: number
  elapsedTime: number
  movingTime: number
  avgHr: number | null
  maxHr: number | null
}

// The tabs of the splits card. Each is a list of segments of the activity:
// whole kilometres, laps (the watch's plus the user's splits), climbs, or
// running / walking / stopped sections.
type TableMode = 'km' | 'laps' | 'climbs' | 'gait'
const TABLE_KEY = 'activity.table'
const TABLE_MODES: TableMode[] = ['km', 'laps', 'climbs', 'gait']
const TABLE_LABELS: Record<TableMode, string> = { km: 'Km', laps: 'Laps', climbs: 'Climbs', gait: 'Run/walk' }
function loadTableMode(): TableMode {
  const v = localStorage.getItem(TABLE_KEY) as TableMode | null
  return v && TABLE_MODES.includes(v) ? v : 'laps'
}
// A last kilometre shorter than this isn't worth a row
const MIN_LAST_KM_M = 50

// Strava zone bounds in bpm; the top zone's max is -1 (open-ended)
interface HrZone { min: number; max: number }

const SMOOTH_KEY = 'activity.smoothing'
const ELEVATION_KEY = 'activity.elevation'

// Climbs: the run is cut at each summit and valley between climbs and descents
// of at least this many metres. Remembered across activities.
const CLIMB_THRESHOLD_KEY = 'activity.climbThreshold'
const CLIMB_THRESHOLDS = [10, 25, 50]
function loadClimbThreshold(): number {
  const v = Number(localStorage.getItem(CLIMB_THRESHOLD_KEY))
  return CLIMB_THRESHOLDS.includes(v) ? v : 25
}

// Run/walk: steps per minute from which a section counts as running.
// Remembered across activities.
const RUN_CADENCE_KEY = 'activity.runCadence'
const RUN_CADENCE_MIN = 110
const RUN_CADENCE_MAX = 180
function loadRunCadence(): number {
  const v = Number(localStorage.getItem(RUN_CADENCE_KEY))
  return v >= RUN_CADENCE_MIN && v <= RUN_CADENCE_MAX ? v : 140
}
// Cadence means steps only for these; on a ride it's pedal revolutions
const FOOT_TYPES = ['Run', 'TrailRun', 'VirtualRun', 'Walk', 'Hike']

// Why a tab is greyed out
const NO_TABLE: Record<TableMode, string> = {
  km: 'No distance data for this activity',
  laps: 'No laps: press lap on your watch, or right-click a chart to add a split',
  climbs: 'No elevation data for this activity',
  gait: 'Needs a run, walk or hike recorded with cadence',
}

// The first cell of a row: km number (or the last part-km), lap number, or the kind of climb.
// text is for screen readers.
function rowLabel(mode: TableMode, sg: Segment, i: number, count: number, climbThreshold: number) {
  if (mode === 'km') {
    const partial = i === count - 1 && sg.distance != null && sg.distance < 995
    const cell = partial ? (sg.distance! / 1000).toFixed(2) : String(i + 1)
    return { cell, text: `Kilometre ${cell}` }
  }
  if (mode === 'gait') {
    const word = GAIT_WORDS[(sg as GaitSegment).gait]
    return { cell: word, text: `Section ${i + 1}, ${word}` }
  }
  if (mode === 'laps') return { cell: String(i + 1), text: `Lap ${i + 1}` }
  const change = sg.elevChange ?? 0
  const kind = change >= climbThreshold ? 'up' : change <= -climbThreshold ? 'down' : 'flat'
  return { cell: <ClimbIcon kind={kind} />, text: `${CLIMB_WORDS[kind]} ${i + 1}` }
}

type ClimbKind = 'up' | 'down' | 'flat'
const CLIMB_WORDS: Record<ClimbKind, string> = { up: 'Climb', down: 'Descent', flat: 'Rolling section' }

// Up arrow (green), down arrow (red) or equals sign (black): the shapes differ
// too, so the colour is never the only clue
function ClimbIcon({ kind }: { kind: ClimbKind }) {
  return (
    <svg className={`climb-icon is-${kind}`} width="16" height="16" viewBox="0 0 16 16"
      role="img" aria-label={CLIMB_WORDS[kind]}>
      <title>{CLIMB_WORDS[kind]}</title>
      {kind === 'up' && <path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" />}
      {kind === 'down' && <path d="M8 3v10M3.5 8.5 8 13l4.5-4.5" />}
      {kind === 'flat' && <path d="M3 6h10M3 10h10" />}
    </svg>
  )
}

function formatElevChange(m: number): string {
  const r = Math.round(m)
  return r > 0 ? `+${r}` : r < 0 ? `\u2212${-r}` : '0'
}

// Elevation is drawn behind the lines with no axis of its own. Its lowest point
// sits a little above the bottom of the plot and its highest at 70% of the
// height, leaving the top clear for the line. A flat run is drawn as if it had
// at least this much climb, so a few metres of noise don't look like hills.
const ELEVATION_MIN_RANGE_M = 40
const ELEVATION_TOP = 0.7
const ELEVATION_BASE = 0.06

// Splits the user adds are kept in this browser, per activity: Strava's API can't write laps
const splitsKey = (activityId: number) => `activity.splits.${activityId}`
// Where the menu goes: at the pointer for a right-click; for a press-and-hold, centred
// above the finger (or below it, near the top of the screen) so the finger doesn't hide it
const MENU_WIDTH = 190
function menuPosition(m: SplitMenu): React.CSSProperties {
  const options = m.removable != null ? 1 : m.indexes.length
  const height = options * 38 + 10
  const clampX = (x: number) => Math.max(8, Math.min(x, window.innerWidth - MENU_WIDTH - 8))
  if (!m.touch) return { left: clampX(m.x), top: Math.min(m.y, window.innerHeight - height - 8) }
  const above = m.y - 24 - height
  return { left: clampX(m.x - MENU_WIDTH / 2), top: above >= 8 ? above : m.y + 24 }
}

function loadSplits(activityId: number): number[] {
  try {
    const v = JSON.parse(localStorage.getItem(splitsKey(activityId)) ?? '[]')
    return Array.isArray(v) ? v.filter(n => Number.isInteger(n) && n > 0) : []
  } catch {
    return []
  }
}

// The right-click menu: the sample(s) it offers to split at (the map can offer one per pass
// of the route), and a split of the user's close enough to remove instead
// focus: the option being pointed at, shown on the charts and map
// touch: opened by press-and-hold, so it sits above the finger instead of under it
interface SplitMenu { indexes: number[]; x: number; y: number; removable: number | null; focus?: number; touch?: boolean }

interface Props {
  onDisconnected: () => void
}

/** Ticks covering [0, max], keeping only those inside the data. */
// Zoomed to a row, the charts show this share of its length on each side, and
// never less than this share of the whole activity, for context
const ZOOM_CONTEXT = 0.15
const ZOOM_MIN_CONTEXT = 0.02

/** Ticks inside [lo, hi]. */
function xTicksIn(lo: number, hi: number, steps: number[]): number[] {
  return niceTicks(lo, hi, 6, steps).filter(t => t >= lo && t <= hi)
}

function xTicksFor(max: number, steps: number[]): number[] {
  return niceTicks(0, max, 6, steps).filter(t => t <= max)
}

function formatTimeTick(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  if (!h) return `${m}m`
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`
}

// True on phones and tablets: no hover, so the hint talks about dragging and
// press-and-hold instead of hovering and right-clicking. A laptop with a
// touchscreen has a mouse too, so it gets the mouse hint.
const NO_HOVER = '(hover: none)'
function useTouchScreen(): boolean {
  const [touch, setTouch] = useState(() => window.matchMedia(NO_HOVER).matches)
  useEffect(() => {
    const mq = window.matchMedia(NO_HOVER)
    const onChange = () => setTouch(mq.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])
  return touch
}

export function ActivityPage({ onDisconnected }: Props) {
  const [activities, setActivities] = useState<ActivitySummary[]>([])
  const [listPage, setListPage] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [streams, setStreams] = useState<Streams | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [xMode, setXMode] = useState<XMode>('distance')
  const [smooth, setSmooth] = useState(() => localStorage.getItem(SMOOTH_KEY) !== 'off')
  const toggleSmooth = () => {
    setSmooth(on => {
      localStorage.setItem(SMOOTH_KEY, on ? 'off' : 'on')
      return !on
    })
  }
  const [showElevation, setShowElevation] = useState(() => localStorage.getItem(ELEVATION_KEY) !== 'off')
  const toggleElevation = () => {
    setShowElevation(on => {
      localStorage.setItem(ELEVATION_KEY, on ? 'off' : 'on')
      return !on
    })
  }
  const [hover, setHover] = useState<number | null>(null)
  const touchScreen = useTouchScreen()
  const [mapExpanded, setMapExpanded] = useState(false)
  const [hrZones, setHrZones] = useState<HrZone[] | null>(null)
  const [zonesNeedReconnect, setZonesNeedReconnect] = useState(false)
  const [laps, setLaps] = useState<Lap[] | null>(null)
  const [preferredTable, setPreferredTable] = useState<TableMode>(loadTableMode)
  const chooseTable = (m: TableMode) => {
    setPreferredTable(m)
    localStorage.setItem(TABLE_KEY, m)
    clearLapSelection()
  }
  // activeLap: the row being pointed at or focused (a preview).
  // selectedLap: the row clicked, which stays highlighted and zooms the map to it.
  const [activeLap, setActiveLap] = useState<number | null>(null)
  const [selectedLap, setSelectedLap] = useState<number | null>(null)
  const clearLapSelection = () => { setActiveLap(null); setSelectedLap(null) }
  const toggleSelectedLap = (i: number) => {
    if (selectedLap === i) {
      // Clicking the selected row again zooms back out; clear the preview too,
      // since a tap on a phone leaves it set
      setSelectedLap(null)
      setActiveLap(null)
    } else {
      setSelectedLap(i)
    }
  }
  const [userSplits, setUserSplits] = useState<number[]>([])
  const [menu, setMenu] = useState<SplitMenu | null>(null)
  const [climbThreshold, setClimbThreshold] = useState(loadClimbThreshold)
  const changeClimbThreshold = (t: number) => {
    setClimbThreshold(t)
    localStorage.setItem(CLIMB_THRESHOLD_KEY, String(t))
    clearLapSelection()
  }

  const [runCadence, setRunCadence] = useState(loadRunCadence)
  const changeRunCadence = (c: number) => {
    setRunCadence(c)
    localStorage.setItem(RUN_CADENCE_KEY, String(c))
    clearLapSelection()
  }

  // The athlete's HR zones from Strava; only zone 2 is shown
  useEffect(() => {
    fetch('/api/strava/zones')
      .then(r => (r.ok ? r.json() : null))
      .then((data: { heartRate: HrZone[] | null; needsReconnect: boolean } | null) => {
        if (!data) return
        setHrZones(data.heartRate)
        setZonesNeedReconnect(data.needsReconnect)
      })
      .catch(() => {})
  }, [])
  const zone2 = hrZones && hrZones.length >= 2 && hrZones[1].max > hrZones[1].min ? hrZones[1] : null

  const handle401 = (res: Response) => {
    if (res.status !== 401) return false
    onDisconnected()
    return true
  }

  const loadList = async (page: number) => {
    try {
      const res = await fetch(`/api/strava/activities?page=${page}&per_page=30`)
      if (handle401(res)) return
      const data = await res.json() as { activities?: ActivitySummary[]; hasMore?: boolean; error?: string }
      if (!res.ok || !data.activities) { setError(data.error ?? 'Could not load activities'); return }
      setActivities(prev => (page === 1 ? data.activities! : [...prev, ...data.activities!]))
      setHasMore(data.hasMore ?? false)
      setListPage(page)
      if (page === 1 && data.activities.length) setSelectedId(data.activities[0].id)
    } catch {
      setError('Could not reach server')
    }
  }

  useEffect(() => { loadList(1) }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (selectedId == null) return
    let cancelled = false
    setLoading(true)
    setError(null)
    setHover(null)
    clearLapSelection()
    setMenu(null)
    const saved = loadSplits(selectedId)
    setUserSplits(saved)
    // Laps are extra: without them the page still shows splits
    fetch(`/api/strava/activities/${selectedId}/laps`)
      .then(res => (res.ok ? res.json() : null))
      .then((data: { laps: Lap[] } | null) => {
        if (cancelled) return
        setLaps(data?.laps ?? null)
      })
      .catch(() => { if (!cancelled) setLaps(null) })
    fetch(`/api/strava/activities/${selectedId}/streams`)
      .then(async res => {
        if (cancelled || handle401(res)) return
        const data = await res.json() as Streams & { error?: string }
        if (cancelled) return
        if (!res.ok) { setError(data.error ?? 'Could not load activity data'); return }
        setStreams(data)
        if (!data.distance) setXMode('time')
      })
      .catch(() => { if (!cancelled) setError('Could not reach server') })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [selectedId]) // eslint-disable-line react-hooks/exhaustive-deps

  const view = useMemo(() => {
    if (!streams || !streams.time.length) return null
    const useDistance = xMode === 'distance' && !!streams.distance
    const xs = useDistance ? streams.distance! : streams.time
    const xMax = xs[xs.length - 1] || 1

    const hr = streams.heartrate
    let hrTicks: number[] | null = null
    let hrPeak: { index: number; label: string } | null = null
    if (hr) {
      // First sample at the activity's max HR
      const maxIndex = hr.reduce((best, v, i) => (v > hr[best] ? i : best), 0)
      hrPeak = { index: maxIndex, label: `Max ${Math.round(hr[maxIndex])} bpm` }
      // Trim the lowest 2% so a slow-to-lock strap at the start doesn't stretch the axis
      // and widen it to take in all of zone 2, so its band is always visible
      const lo = Math.min(quantile(hr, 0.02) ?? 0, zone2?.min ?? Infinity)
      const hi = Math.max(Math.max(...hr), zone2?.max ?? -Infinity)
      hrTicks = niceTicks(lo, hi, 5, DECIMAL_STEPS)
    }

    // Axes come from the raw data, so toggling smoothing changes only the lines
    const rawPace = streams.velocity ? paceSeries(streams.velocity) : null
    let paceTicks: number[] | null = null
    if (rawPace) {
      const fast = quantile(rawPace, 0.01)
      const slow = quantile(rawPace, 0.98)
      if (fast != null && slow != null) paceTicks = niceTicks(fast, slow, 5, PACE_STEPS)
    }

    // Pace is smoothed as speed, then converted: averaging sec/km directly
    // would over-weight slow moments
    const { time } = streams
    const hrLine = hr && smooth ? rollingMean(hr, time, SMOOTHING_WINDOW_SEC) : hr
    const pace = streams.velocity && smooth
      ? paceSeries(rollingMean(streams.velocity, time, SMOOTHING_WINDOW_SEC).map(v => v ?? 0))
      : rawPace

    let elevation: { ys: number[]; lo: number; hi: number; min: number; max: number } | null = null
    const alt = streams.altitude
    if (alt && alt.length === xs.length) {
      const min = Math.min(...alt)
      const max = Math.max(...alt)
      const range = Math.max(max - min, ELEVATION_MIN_RANGE_M)
      // Solve for the plot's bottom (lo) and top (hi) in metres
      const span = range / (ELEVATION_TOP - ELEVATION_BASE)
      const lo = min - ELEVATION_BASE * span
      elevation = { ys: alt, lo, hi: lo + span, min, max }
    }

    return {
      useDistance,
      elevation,
      xs,
      xDomain: [0, xMax] as [number, number],
      xSteps: useDistance ? DECIMAL_STEPS.map(s => s * 1000) : TIME_STEPS,
      xTicks: xTicksFor(xMax, useDistance ? DECIMAL_STEPS.map(s => s * 1000) : TIME_STEPS),
      hrTicks,
      hrPeak,
      hrLine,
      pace,
      paceTicks,
    }
  }, [streams, xMode, smooth, zone2?.min, zone2?.max])

  const selected = activities.find(a => a.id === selectedId)
  const hasRoute = !!streams?.latlng && streams.latlng.length > 1

  // The splits card's three lists, all measured from the streams the same way
  // Laps: the watch's lap presses (a single lap means none) plus the user's own splits
  const watchStarts = useMemo(
    () => (laps && laps.length > 1 ? laps.slice(1).map(l => l.startIndex) : []),
    [laps],
  )
  const lapSegments = useMemo(
    () => (streams ? segmentsAt(streams, [...watchStarts, ...userSplits]) : []),
    [streams, watchStarts, userSplits],
  )
  const kmSegments = useMemo(() => {
    if (!streams?.distance) return []
    const segs = segmentsAt(streams, kmStarts(streams))
    const tail = segs[segs.length - 1]
    return segs.length > 1 && tail.distance != null && tail.distance < MIN_LAST_KM_M ? segs.slice(0, -1) : segs
  }, [streams])
  // Climbs: cut at the turning points of the smoothed elevation
  const hasAltitude = !!streams?.altitude && streams.altitude.length === streams.time.length
  const climbSegments = useMemo(() => {
    if (!streams || !hasAltitude) return []
    const pivots = climbPivots(rollingMean(streams.altitude!, streams.time, SMOOTHING_WINDOW_SEC), climbThreshold)
    return segmentsAt(streams, pivots)
  }, [streams, hasAltitude, climbThreshold])

  const onFoot = FOOT_TYPES.includes(selected?.type ?? '')
  const runWalkSegments = useMemo(
    () => (streams && onFoot ? gaitSegments(streams, runCadence) : []),
    [streams, onFoot, runCadence],
  )

  const tableSegments: Record<TableMode, Segment[]> = {
    km: kmSegments, laps: lapSegments, climbs: climbSegments, gait: runWalkSegments,
  }
  const available: Record<TableMode, boolean> = {
    km: kmSegments.length > 0,
    laps: lapSegments.length > 1,
    climbs: hasAltitude,
    gait: runWalkSegments.length > 0,
  }
  // The chosen tab, or the first that has something to show
  const tableMode: TableMode | null = available[preferredTable]
    ? preferredTable
    : (['laps', 'km', 'climbs'] as const).find(m => available[m]) ?? null
  const segments = tableMode ? tableSegments[tableMode] : []
  const userSplitSet = new Set(userSplits)

  // The chart markers for the tab: lap presses and splits, or climb turning points
  const lapMarkers = view && (tableMode === 'laps' || tableMode === 'climbs' || tableMode === 'gait')
    ? segments.slice(1).map(sg => ({
      x: view.xs[sg.startIndex],
      custom: tableMode === 'laps' && userSplitSet.has(sg.startIndex),
      auto: tableMode === 'climbs' || tableMode === 'gait',
    }))
    : undefined
  const shownLap = activeLap ?? selectedLap
  const activeSeg = shownLap != null ? segments[shownLap] : undefined
  const selectedSeg = selectedLap != null ? segments[selectedLap] : undefined
  const selectedRange: [number, number] | null = selectedSeg ? [selectedSeg.startIndex, selectedSeg.endIndex] : null

  // The charts' x-axis: the whole activity, or zoomed to the selected row with some context either side
  const zoom = view && selectedRange ? (() => {
    const [full0, full1] = view.xDomain
    const a = view.xs[selectedRange[0]]
    const b = view.xs[selectedRange[1]]
    const pad = Math.max((b - a) * ZOOM_CONTEXT, (full1 - full0) * ZOOM_MIN_CONTEXT)
    const domain: [number, number] = [Math.max(full0, a - pad), Math.min(full1, b + pad)]
    return { domain, ticks: xTicksIn(domain[0], domain[1], view.xSteps) }
  })() : null
  const chartDomain = zoom?.domain ?? view?.xDomain ?? [0, 1]
  const chartTicks = zoom?.ticks ?? view?.xTicks ?? []
  const zoomLabel = zoom && tableMode && selectedSeg
    ? rowLabel(tableMode, selectedSeg, selectedLap!, segments.length, climbThreshold).text
    : null
  const activeRange: [number, number] | null = activeSeg ? [activeSeg.startIndex, activeSeg.endIndex] : null
  const activeSpan: [number, number] | null = activeRange && view
    ? [view.xs[activeRange[0]], view.xs[activeRange[1]]]
    : null

  // While the menu is open the crosshair stays where it was opened
  const shownHover = menu ? (menu.removable ?? menu.focus ?? menu.indexes[0]) : hover
  // The row under the crosshair, marked in the table
  const lapAtHover = shownHover != null
    ? segments.findIndex(sg => shownHover >= sg.startIndex && shownHover < sg.endIndex)
    : -1

  const saveSplits = (next: number[]) => {
    setUserSplits(next)
    if (selectedId == null) return
    if (next.length) localStorage.setItem(splitsKey(selectedId), JSON.stringify(next))
    else localStorage.removeItem(splitsKey(selectedId))
  }
  const addSplit = (i: number) => {
    if (!streams || i <= 0 || i >= streams.time.length - 1) return
    if (watchStarts.includes(i) || userSplits.includes(i)) return
    saveSplits([...userSplits, i].sort((a, b) => a - b))
    chooseTable('laps')
  }
  const removeSplit = (i: number) => {
    saveSplits(userSplits.filter(x => x !== i))
    clearLapSelection()
  }

  // A split of the user's within about 1% of the chart's width of sample i
  const nearbySplit = (i: number): number | null => {
    if (!view) return null
    const tolerance = (chartDomain[1] - chartDomain[0]) * 0.01
    let best: number | null = null
    for (const u of userSplits) {
      const dist = Math.abs(view.xs[Math.min(u, view.xs.length - 1)] - view.xs[i])
      if (dist <= tolerance && (best == null || dist < Math.abs(view.xs[best] - view.xs[i]))) best = u
    }
    return best
  }
  const whereLabel = (i: number) => streams?.distance
    ? `${formatKm(streams.distance[i])} km`
    : formatDuration(streams?.time[i] ?? 0)
  const openMenu = (i: number, x: number, y: number, touch?: boolean) =>
    setMenu({ indexes: [i], x, y, removable: nearbySplit(i), touch })
  const openMapMenu = (passes: number[], x: number, y: number, isNear: (i: number) => boolean, touch?: boolean) => {
    const removable = userSplits.find(isNear) ?? null
    setMenu({ indexes: passes, x, y, removable, touch })
  }

  // S adds a split at the crosshair, from anywhere on the page
  const onSplitKey = useRef<(e: KeyboardEvent) => void>(() => {})
  onSplitKey.current = (e: KeyboardEvent) => {
    // Escape drops the selected row and zooms the map back out (the menu, if open, closes first)
    if (e.key === 'Escape' && !menu && selectedLap != null) { clearLapSelection(); return }
    if (e.key !== 's' && e.key !== 'S') return
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return
    const t = e.target as HTMLElement | null
    if (t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName))) return
    if (shownHover == null) return
    e.preventDefault()
    addSplit(shownHover)
    setMenu(null)
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => onSplitKey.current(e)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // Close the menu on Escape, a click elsewhere, scrolling the page or resizing.
  // A little scroll is allowed: a held finger can nudge the page as it lifts.
  const menuRef = useRef<HTMLDivElement>(null)
  const menuOpen = menu != null
  useEffect(() => {
    if (!menuOpen) return
    const close = () => setMenu(null)
    const scrollStart = window.scrollY
    const onScroll = () => { if (Math.abs(window.scrollY - scrollStart) > 40) close() }
    const onDown = (e: PointerEvent) => { if (!menuRef.current?.contains(e.target as Node)) close() }
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close() }
    window.addEventListener('pointerdown', onDown)
    window.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('pointerdown', onDown)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', close)
    }
  }, [menuOpen])
  const elevationShown = showElevation && !!view?.elevation
  // Rounded, so zoomed-in ticks like 2.3 km don't print as 2.3000000000000003
  const formatX = view?.useDistance ? (m: number) => String(Math.round(m / 10) / 100) : formatTimeTick

  // Readout for the crosshair position, shared by both charts
  const readout = (() => {
    if (!streams || !view || shownHover == null) return null
    const hr = view.hrLine?.[shownHover]
    const pace = view.pace?.[shownHover]
    return {
      where: [
        streams.distance ? `${formatKm(streams.distance[shownHover])} km` : null,
        formatDuration(streams.time[shownHover]),
      ].filter(Boolean).join(' · '),
      hr: hr != null ? `${Math.round(hr)} bpm` : '—',
      pace: pace != null ? `${formatPace(pace)} /km` : 'stopped',
      elevation: view.elevation && showElevation ? `${Math.round(view.elevation.ys[shownHover])} m` : null,
    }
  })()

  return (
    <div className="activity-page">
      <div className="activity-controls">
        <select
          className="input activity-select"
          value={selectedId ?? ''}
          onChange={e => setSelectedId(Number(e.target.value))}
          aria-label="Activity"
        >
          {!activities.length && <option value="">Loading activities…</option>}
          {activities.map(a => (
            <option key={a.id} value={a.id}>
              {a.date} · {a.name}{a.type ? ` (${a.type})` : ''}
            </option>
          ))}
        </select>
        {hasMore && (
          <button type="button" className="save-btn" onClick={() => loadList(listPage + 1)}>
            Older
          </button>
        )}
        <div className="pill-group" role="group" aria-label="X axis">
          {(['distance', 'time'] as const).map(m => (
            <button
              key={m}
              type="button"
              className={`pill ${xMode === m ? 'active' : ''}`}
              disabled={m === 'distance' && streams != null && !streams.distance}
              onClick={() => setXMode(m)}
            >
              {m === 'distance' ? 'Distance' : 'Time'}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`pill smooth-toggle ${smooth ? 'active' : ''}`}
          aria-pressed={smooth}
          title={`${SMOOTHING_WINDOW_SEC}-second rolling average`}
          onClick={toggleSmooth}
        >
          Smoothing
        </button>
        <button
          type="button"
          className={`pill ${showElevation && view?.elevation ? 'active' : ''}`}
          aria-pressed={showElevation && !!view?.elevation}
          disabled={!!view && !view.elevation}
          title={view && !view.elevation ? 'No elevation data for this activity' : 'Show elevation behind the charts'}
          onClick={toggleElevation}
        >
          Elevation
        </button>
      </div>

      {error && <div className="strava-modal-error">{error}</div>}

      {view && (
        <div className={`card charts ${loading ? 'is-loading' : ''}`}>
          {selected && <h2 className="charts-title">{selected.name}</h2>}
          {elevationShown && (
            <p className="chart-meta">
              <span className="readout-key elevation-key" />
              Grey: elevation, {Math.round(view.elevation!.min)}–{Math.round(view.elevation!.max)} m
            </p>
          )}

          <div className="chart-readout" aria-live="polite">
            {readout ? (
              <>
                <span className="readout-where">{readout.where}</span>
                {streams?.heartrate && (
                  <span className="readout-item">
                    <span className="readout-key" style={{ background: HR_COLOR }} />
                    <strong>{readout.hr}</strong> HR
                  </span>
                )}
                {view.pace && (
                  <span className="readout-item">
                    <span className="readout-key" style={{ background: PACE_COLOR }} />
                    <strong>{readout.pace}</strong> pace
                  </span>
                )}
                {readout.elevation && (
                  <span className="readout-item">
                    <span className="readout-key elevation-key" />
                    <strong>{readout.elevation}</strong> elev
                  </span>
                )}
              </>
            ) : (
              <span className="readout-hint">
                {touchScreen
                  ? 'Drag the charts to read values · press and hold to add a split'
                  : 'Hover the charts to read values · right-click or press S to add a split'}
              </span>
            )}
          </div>

          {view.hrLine && view.hrTicks ? (
            <StreamChart
              title="Heart rate" unit="bpm" color={HR_COLOR}
              xs={view.xs} ys={view.hrLine!}
              xDomain={chartDomain} xTicks={chartTicks} yTicks={view.hrTicks}
              formatX={formatX} formatY={v => String(v)}
              peak={view.hrPeak ?? undefined}
              band={zone2 ? { from: zone2.min, to: zone2.max, label: `HZ2 ${zone2.min}–${zone2.max}` } : undefined}
              markers={lapMarkers} span={activeSpan} backdrop={elevationShown ? view.elevation : null}
              hoverIndex={shownHover} onHover={setHover} onMenu={openMenu}
            />
          ) : (
            <p className="chart-empty">No heart rate data for this activity.</p>
          )}
          {view.hrLine && zonesNeedReconnect && (
            <p className="chart-note">
              To show your HR zone 2, <a href="/api/strava/login">reconnect Strava</a> and allow access to your profile.
            </p>
          )}

          {view.pace && view.paceTicks ? (
            <StreamChart
              title="Pace" unit="min/km, faster is up" color={PACE_COLOR}
              xs={view.xs} ys={view.pace} invertY
              xDomain={chartDomain} xTicks={chartTicks} yTicks={view.paceTicks}
              formatX={formatX} formatY={formatPace}
              markers={lapMarkers} span={activeSpan} backdrop={elevationShown ? view.elevation : null}
              hoverIndex={shownHover} onHover={setHover} onMenu={openMenu}
            />
          ) : (
            <p className="chart-empty">No pace data for this activity.</p>
          )}

          <div className="chart-xlabel">
            {view.useDistance ? 'Distance (km)' : 'Elapsed time'}
            {zoomLabel && (
              <>
                {' · '}zoomed to {zoomLabel.toLowerCase()}{' · '}
                <button type="button" className="link-btn" onClick={clearLapSelection}>Show whole run</button>
              </>
            )}
          </div>
        </div>
      )}

      {view && (hasRoute || tableMode) && (
        <div className={`activity-row ${mapExpanded ? 'map-expanded' : ''} ${loading ? 'is-loading' : ''}`}>
          {hasRoute && (
            <div className="card map-card">
              <RouteMap
                latlng={streams!.latlng!}
                hoverIndex={shownHover}
                expanded={mapExpanded}
                onToggleExpanded={() => setMapExpanded(x => !x)}
                highlight={activeRange}
                fitRange={selectedRange}
                onMenu={openMapMenu}
              />
            </div>
          )}
          {tableMode && (
            <div className="card splits">
              <div className="splits-head">
                <div className="pill-group table-switch" role="tablist" aria-label="Splits">
                  {TABLE_MODES.map(m => (
                    <button
                      key={m}
                      type="button"
                      role="tab"
                      className={`pill ${tableMode === m ? 'active' : ''}`}
                      aria-selected={tableMode === m}
                      disabled={!available[m]}
                      title={available[m] ? undefined : NO_TABLE[m]}
                      onClick={() => chooseTable(m)}
                    >
                      {TABLE_LABELS[m]}{available[m] && m !== 'km' ? ` (${tableSegments[m].length})` : ''}
                    </button>
                  ))}
                </div>
                {tableMode === 'climbs' && (
                  <label className="climb-select">
                    At least
                    <select
                      className="input"
                      value={climbThreshold}
                      onChange={e => changeClimbThreshold(Number(e.target.value))}
                      title="The smallest climb or descent that counts"
                    >
                      {CLIMB_THRESHOLDS.map(t => <option key={t} value={t}>{t} m</option>)}
                    </select>
                  </label>
                )}
              </div>

              {tableMode === 'gait' && (
                <>
                  <label className="cadence-cutoff">
                    <span>Running from <strong>{runCadence}</strong> steps/min</span>
                    <input
                      type="range"
                      min={RUN_CADENCE_MIN} max={RUN_CADENCE_MAX} step={2}
                      value={runCadence}
                      onChange={e => changeRunCadence(Number(e.target.value))}
                    />
                  </label>
                  <ul className="gait-totals">
                    {gaitTotals(runWalkSegments).map(t => (
                      <li key={t.gait}>
                        <strong>{GAIT_WORDS[t.gait]}</strong> {formatDuration(t.time)}
                        {t.gait !== 'stop' && t.distance != null && ` · ${formatKm(t.distance)} km`}
                      </li>
                    ))}
                  </ul>
                </>
              )}

              <table className="splits-table laps-table" role="tabpanel" onMouseLeave={() => setActiveLap(null)}>
                <thead>
                  <tr>
                    <th>{tableMode === 'km' ? 'km' : tableMode === 'laps' ? 'Lap' : tableMode === 'gait' ? 'Type' : 'Climb'}</th>
                    {tableMode !== 'km' && <th>km</th>}
                    <th>Time</th><th>Pace /km</th>
                    {tableMode === 'gait' && <th title="Average steps per minute">Steps/min</th>}
                    <th className={tableMode === 'climbs' ? 'col-emph' : undefined}>Avg HR</th>
                    {hasAltitude && <th title="Elevation change">Elev m</th>}
                    {tableMode === 'climbs' && <th title="Average grade">Grade</th>}
                  </tr>
                </thead>
                <tbody>
                  {segments.map((sg, i) => {
                    const custom = tableMode === 'laps' && userSplitSet.has(sg.startIndex)
                    const km = sg.distance != null ? formatKm(sg.distance) : null
                    const label = rowLabel(tableMode, sg, i, segments.length, climbThreshold)
                    const grade = sg.distance && sg.elevChange != null && sg.distance >= 50
                      ? (sg.elevChange / sg.distance) * 100
                      : null
                    return (
                      <tr
                        key={sg.startIndex}
                        className={`${shownLap === i ? 'is-active' : ''} ${selectedLap === i ? 'is-selected' : ''} ${lapAtHover === i ? 'is-current' : ''}`}
                        aria-selected={selectedLap === i}
                        tabIndex={0}
                        aria-label={`${label.text}${custom ? ', from your split' : ''}: ${km != null ? `${km} km in ` : ''}${formatDuration(sg.time)}. Select it to zoom the map to it.`}
                        onMouseEnter={() => setActiveLap(i)}
                        onFocus={() => setActiveLap(i)}
                        onBlur={() => setActiveLap(null)}
                        onClick={() => toggleSelectedLap(i)}
                        onKeyDown={e => {
                          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleSelectedLap(i) }
                        }}
                      >
                        <td>
                          {label.cell}
                          {custom && <span className="lap-tag" title="Your split. Right-click it on a chart to remove it.">split</span>}
                        </td>
                        {tableMode !== 'km' && <td>{km ?? '—'}</td>}
                        <td>{formatDuration(sg.time)}</td>
                        <td>{sg.distance != null && sg.distance >= 10 ? formatPace(sg.time / (sg.distance / 1000)) : '—'}</td>
                        {tableMode === 'gait' && (
                          <td>{(sg as GaitSegment).cadence != null ? Math.round((sg as GaitSegment).cadence!) : '—'}</td>
                        )}
                        <td className={tableMode === 'climbs' ? 'col-emph' : undefined}>
                          {sg.avgHr != null ? Math.round(sg.avgHr) : '—'}
                        </td>
                        {hasAltitude && <td>{sg.elevChange != null ? formatElevChange(sg.elevChange) : '—'}</td>}
                        {tableMode === 'climbs' && <td>{grade != null ? `${grade.toFixed(1)}%` : '—'}</td>}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
              <p className="splits-note">
                {tableMode === 'laps'
                  ? `${watchStarts.length ? 'Laps from your watch' : 'Laps'}${userSplits.length ? `${watchStarts.length ? ' and' : ' from'} your splits` : ''}.`
                  : tableMode === 'climbs'
                    ? `Cut at the top and bottom of each climb or descent of ${climbThreshold} m or more.`
                    : tableMode === 'gait'
                      ? 'Worked out from your cadence. Changes shorter than 10 seconds are ignored.'
                      : ''}
                {' '}Point at a row to see it on the charts and map; click it to zoom the map to it. Elapsed time, including stops.
                {tableMode === 'laps' && userSplits.length > 0 && (
                  <>
                    {' '}
                    <button type="button" className="link-btn" onClick={() => saveSplits([])}>
                      Clear your splits
                    </button>
                  </>
                )}
              </p>
            </div>
          )}
        </div>
      )}

      {menu && streams && (
        <div
          ref={menuRef}
          className="split-menu"
          role="menu"
          aria-label="Split"
          style={menuPosition(menu)}
        >
          {menu.removable == null ? (
            menu.indexes.map((i, k) => (
              <button
                key={i}
                type="button"
                role="menuitem"
                autoFocus={k === 0}
                disabled={watchStarts.includes(i)}
                onClick={() => { addSplit(i); setMenu(null) }}
                onPointerEnter={() => setMenu(m => (m ? { ...m, focus: i } : m))}
                onFocus={() => setMenu(m => (m ? { ...m, focus: i } : m))}
              >
                Split here
                <span className="split-menu-where">{whereLabel(i)}</span>
              </button>
            ))
          ) : (
            // Right beside one of the user's splits: offer to remove it, not a lap a few metres long
            <button type="button" role="menuitem" autoFocus onClick={() => { removeSplit(menu.removable!); setMenu(null) }}>
              Remove split
              <span className="split-menu-where">{whereLabel(menu.removable)}</span>
            </button>
          )}
        </div>
      )}

      {!view && loading && <div className="strava-modal-status">Loading…</div>}
    </div>
  )
}

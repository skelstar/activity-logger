import { useEffect, useMemo, useState } from 'react'
import { StreamChart } from './StreamChart'
import { RouteMap } from './RouteMap'
import {
  DECIMAL_STEPS, PACE_STEPS, TIME_STEPS, Streams,
  SMOOTHING_WINDOW_SEC, formatDuration, formatKm, formatPace, kmSplits, niceTicks, paceSeries, quantile,
  rollingMean,
} from './streams'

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

type TableMode = 'splits' | 'laps'

// Strava zone bounds in bpm; the top zone's max is -1 (open-ended)
interface HrZone { min: number; max: number }

const SMOOTH_KEY = 'activity.smoothing'

interface Props {
  onDisconnected: () => void
}

/** Ticks covering [0, max], keeping only those inside the data. */
function xTicksFor(max: number, steps: number[]): number[] {
  return niceTicks(0, max, 6, steps).filter(t => t <= max)
}

function formatTimeTick(sec: number): string {
  const h = Math.floor(sec / 3600)
  const m = Math.round((sec % 3600) / 60)
  if (!h) return `${m}m`
  return m ? `${h}h${String(m).padStart(2, '0')}` : `${h}h`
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
  const [hover, setHover] = useState<number | null>(null)
  const [mapExpanded, setMapExpanded] = useState(false)
  const [hrZones, setHrZones] = useState<HrZone[] | null>(null)
  const [zonesNeedReconnect, setZonesNeedReconnect] = useState(false)
  const [laps, setLaps] = useState<Lap[] | null>(null)
  const [tableMode, setTableMode] = useState<TableMode>('splits')
  const [activeLap, setActiveLap] = useState<number | null>(null)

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
    setActiveLap(null)
    // Laps are extra: without them the page still shows splits
    fetch(`/api/strava/activities/${selectedId}/laps`)
      .then(res => (res.ok ? res.json() : null))
      .then((data: { laps: Lap[] } | null) => {
        if (cancelled) return
        const got = data?.laps ?? null
        setLaps(got)
        // An activity with no lap presses comes back as one lap: nothing to show
        setTableMode(got && got.length > 1 ? 'laps' : 'splits')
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

    return {
      useDistance,
      xs,
      xDomain: [0, xMax] as [number, number],
      xTicks: xTicksFor(xMax, useDistance ? DECIMAL_STEPS.map(s => s * 1000) : TIME_STEPS),
      hrTicks,
      hrPeak,
      hrLine,
      pace,
      paceTicks,
      splits: kmSplits(streams),
    }
  }, [streams, xMode, smooth, zone2?.min, zone2?.max])

  const selected = activities.find(a => a.id === selectedId)
  const hasLaps = !!laps && laps.length > 1
  const showLaps = hasLaps && tableMode === 'laps'

  // Lap positions on the x-axis, clamped in case the streams came back shorter
  const lapRange = (lap: Lap): [number, number] | null => {
    if (!view) return null
    const last = view.xs.length - 1
    return [Math.min(lap.startIndex, last), Math.min(lap.endIndex, last)]
  }
  const lapMarkers = showLaps && view
    ? laps!.slice(1).map(l => view.xs[Math.min(l.startIndex, view.xs.length - 1)])
    : undefined
  const activeRange = showLaps && activeLap != null && laps![activeLap] ? lapRange(laps![activeLap]) : null
  const activeSpan: [number, number] | null = activeRange && view
    ? [view.xs[activeRange[0]], view.xs[activeRange[1]]]
    : null
  // The lap under the crosshair, marked in the table
  const lapAtHover = showLaps && hover != null
    ? laps!.findIndex(l => hover >= l.startIndex && hover <= l.endIndex)
    : -1
  const hasRoute = !!streams?.latlng && streams.latlng.length > 1
  const formatX = view?.useDistance ? (m: number) => `${m / 1000}` : formatTimeTick

  // Readout for the crosshair position, shared by both charts
  const readout = (() => {
    if (!streams || !view || hover == null) return null
    const hr = view.hrLine?.[hover]
    const pace = view.pace?.[hover]
    return {
      where: [
        streams.distance ? `${formatKm(streams.distance[hover])} km` : null,
        formatDuration(streams.time[hover]),
      ].filter(Boolean).join(' · '),
      hr: hr != null ? `${Math.round(hr)} bpm` : '—',
      pace: pace != null ? `${formatPace(pace)} /km` : 'stopped',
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
      </div>

      {error && <div className="strava-modal-error">{error}</div>}

      {view && (
        <div className={`card charts ${loading ? 'is-loading' : ''}`}>
          {selected && <h2 className="charts-title">{selected.name}</h2>}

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
              </>
            ) : (
              <span className="readout-hint">Hover or drag across the charts to read values</span>
            )}
          </div>

          {view.hrLine && view.hrTicks ? (
            <StreamChart
              title="Heart rate" unit="bpm" color={HR_COLOR}
              xs={view.xs} ys={view.hrLine!}
              xDomain={view.xDomain} xTicks={view.xTicks} yTicks={view.hrTicks}
              formatX={formatX} formatY={v => String(v)}
              peak={view.hrPeak ?? undefined}
              band={zone2 ? { from: zone2.min, to: zone2.max, label: `HZ2 ${zone2.min}–${zone2.max}` } : undefined}
              markers={lapMarkers} span={activeSpan}
              hoverIndex={hover} onHover={setHover}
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
              xDomain={view.xDomain} xTicks={view.xTicks} yTicks={view.paceTicks}
              formatX={formatX} formatY={formatPace}
              markers={lapMarkers} span={activeSpan}
              hoverIndex={hover} onHover={setHover}
            />
          ) : (
            <p className="chart-empty">No pace data for this activity.</p>
          )}

          <div className="chart-xlabel">{view.useDistance ? 'Distance (km)' : 'Elapsed time'}</div>
        </div>
      )}

      {view && (hasRoute || view.splits.length > 0 || hasLaps) && (
        <div className={`activity-row ${mapExpanded ? 'map-expanded' : ''} ${loading ? 'is-loading' : ''}`}>
          {hasRoute && (
            <div className="card map-card">
              <RouteMap
                latlng={streams!.latlng!}
                hoverIndex={hover}
                expanded={mapExpanded}
                onToggleExpanded={() => setMapExpanded(x => !x)}
                highlight={activeRange}
              />
            </div>
          )}
          {(view.splits.length > 0 || hasLaps) && (
            <div className="card splits">
              {hasLaps ? (
                <div className="pill-group table-switch" role="group" aria-label="Table">
                  {(['laps', 'splits'] as const).map(m => (
                    <button
                      key={m}
                      type="button"
                      className={`pill ${tableMode === m ? 'active' : ''}`}
                      aria-pressed={tableMode === m}
                      disabled={m === 'splits' && !view.splits.length}
                      onClick={() => { setTableMode(m); setActiveLap(null) }}
                    >
                      {m === 'laps' ? `Laps (${laps!.length})` : 'Km splits'}
                    </button>
                  ))}
                </div>
              ) : (
                <h3 className="splits-title">Splits</h3>
              )}

              {showLaps ? (
                <table className="splits-table laps-table" onMouseLeave={() => setActiveLap(null)}>
                  <thead>
                    <tr><th>Lap</th><th>km</th><th>Time</th><th>Pace /km</th><th>Avg HR</th></tr>
                  </thead>
                  <tbody>
                    {laps!.map((l, i) => (
                      <tr
                        key={i}
                        className={`${activeLap === i ? 'is-active' : ''} ${lapAtHover === i ? 'is-current' : ''}`}
                        tabIndex={0}
                        aria-label={`Lap ${i + 1}: ${formatKm(l.distance)} km in ${formatDuration(l.elapsedTime)}. Shows it on the charts and map.`}
                        onMouseEnter={() => setActiveLap(i)}
                        onFocus={() => setActiveLap(i)}
                        onBlur={() => setActiveLap(null)}
                        onClick={() => setActiveLap(a => (a === i ? null : i))}
                      >
                        <td>{i + 1}</td>
                        <td>{formatKm(l.distance)}</td>
                        <td>{formatDuration(l.elapsedTime)}</td>
                        <td>{l.distance >= 10 ? formatPace(l.elapsedTime / (l.distance / 1000)) : '—'}</td>
                        <td>{l.avgHr != null ? Math.round(l.avgHr) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <table className="splits-table">
                  <thead>
                    <tr><th>km</th><th>Time</th><th>Pace /km</th><th>Avg HR</th></tr>
                  </thead>
                  <tbody>
                    {view.splits.map(s => (
                      <tr key={s.label}>
                        <td>{s.label}</td>
                        <td>{formatDuration(s.time)}</td>
                        <td>{formatPace(s.pace)}</td>
                        <td>{s.avgHr != null ? Math.round(s.avgHr) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
              <p className="splits-note">
                {showLaps
                  ? 'Laps from your watch. Point at a lap to see it on the charts and map. Elapsed time, including stops.'
                  : 'Elapsed time, including stops.'}
              </p>
            </div>
          )}
        </div>
      )}

      {!view && loading && <div className="strava-modal-status">Loading…</div>}
    </div>
  )
}

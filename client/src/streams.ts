// Pure helpers for Strava activity streams: pace, splits, axis ticks, formatting.

export interface Streams {
  time: number[]                // seconds since start, one per sample
  distance: number[] | null     // metres
  heartrate: number[] | null    // bpm
  velocity: number[] | null     // m/s (Strava's velocity_smooth)
  altitude: number[] | null     // metres above sea level
  latlng: [number, number][] | null   // GPS track; null for treadmill / indoor
  cadence: number[] | null      // as Strava gives it: for runs, steps per minute of one leg
}

// Slower than this counts as stopped: pace is left blank rather than plotting
// a spike towards infinity (0.8 m/s is about 21 min/km).
export const MIN_MOVING_SPEED = 0.8

/** Pace in seconds per km, or null where stopped. */
export function paceSeries(velocity: number[]): (number | null)[] {
  return velocity.map(v => (v >= MIN_MOVING_SPEED ? 1000 / v : null))
}

export function formatPace(secPerKm: number): string {
  const s = Math.round(secPerKm)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

export function formatDuration(sec: number): string {
  const s = Math.round(sec)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const ss = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

export function formatKm(metres: number): string {
  return (metres / 1000).toFixed(2)
}

/** The q-th quantile (0..1) of the non-null values, or null if there are none. */
export function quantile(values: (number | null)[], q: number): number | null {
  const sorted = values.filter((v): v is number => v != null).sort((a, b) => a - b)
  if (!sorted.length) return null
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))]
}

/**
 * The smallest step from `steps` that splits [lo, hi] into at most `maxTicks`
 * intervals, and the tick values on that step covering the range.
 */
export function niceTicks(lo: number, hi: number, maxTicks: number, steps: number[]): number[] {
  const range = hi - lo || 1
  const step = steps.find(s => range / s <= maxTicks) ?? steps[steps.length - 1]
  const start = Math.floor(lo / step) * step
  const end = Math.ceil(hi / step) * step
  const ticks: number[] = []
  for (let v = start; v <= end + step / 1000; v += step) ticks.push(Number(v.toFixed(6)))
  return ticks
}

/** 1, 2, 2.5, 5 × powers of ten: for km and bpm axes. */
export const DECIMAL_STEPS = [-2, -1, 0, 1, 2, 3].flatMap(p => [1, 2, 2.5, 5].map(m => m * 10 ** p))
/** Seconds-per-km steps for a pace axis. */
export const PACE_STEPS = [5, 10, 15, 30, 60, 120, 300, 600]
/** Seconds steps for an elapsed-time axis. */
export const TIME_STEPS = [60, 120, 300, 600, 900, 1800, 3600, 7200]

/** Index of the sample whose x is nearest to `x` (xs must be ascending). */
export function nearestIndex(xs: number[], x: number): number {
  let lo = 0
  let hi = xs.length - 1
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1
    if (xs[mid] < x) lo = mid
    else hi = mid
  }
  return Math.abs(xs[hi] - x) < Math.abs(xs[lo] - x) ? hi : lo
}

/** Seconds in the rolling window used when smoothing is on. */
export const SMOOTHING_WINDOW_SEC = 30

/**
 * Centered rolling mean over a time window (time must be ascending). Nulls are
 * skipped; a point whose window holds no values stays null.
 */
export function rollingMean(values: (number | null)[], time: number[], windowSec: number): (number | null)[] {
  const half = windowSec / 2
  const out: (number | null)[] = new Array(values.length)
  let lo = 0
  let hi = 0       // window is [lo, hi)
  let sum = 0
  let n = 0
  for (let i = 0; i < values.length; i++) {
    while (hi < values.length && time[hi] <= time[i] + half) {
      const v = values[hi++]
      if (v != null) { sum += v; n++ }
    }
    while (time[lo] < time[i] - half) {
      const v = values[lo++]
      if (v != null) { sum -= v; n-- }
    }
    out[i] = n ? sum / n : null
  }
  return out
}

export interface Segment {
  startIndex: number
  endIndex: number             // the next segment's start, or the last sample
  distance: number | null      // null without a distance stream
  time: number                 // elapsed seconds, including stops
  avgHr: number | null
  elevChange: number | null    // metres, end minus start; null without altitude
}

/**
 * Cut the activity at the given sample indexes (each one starts a new
 * segment) and measure each piece the same way as kmSplits.
 */
export function segmentsAt(s: Streams, starts: number[]): Segment[] {
  const { time, distance, heartrate, altitude } = s
  const last = time.length - 1
  if (last < 1) return []
  const cuts = [...new Set(starts.filter(i => i > 0 && i < last))].sort((a, b) => a - b)
  const bounds = [0, ...cuts, last]
  const out: Segment[] = []
  for (let k = 0; k < bounds.length - 1; k++) {
    const start = bounds[k]
    const end = bounds[k + 1]
    let avgHr: number | null = null
    if (heartrate && end > start) {
      let sum = 0
      for (let i = start + 1; i <= end; i++) sum += heartrate[i]
      avgHr = sum / (end - start)
    }
    out.push({
      startIndex: start,
      endIndex: end,
      distance: distance ? distance[end] - distance[start] : null,
      time: time[end] - time[start],
      avgHr,
      elevChange: altitude && altitude.length === time.length ? altitude[end] - altitude[start] : null,
    })
  }
  return out
}

/**
 * Turning points of the elevation profile: the summits and valleys between
 * climbs and descents of at least thresholdM metres. Smaller bumps are
 * ignored. Pass smoothed altitude, so GPS jitter doesn't add up.
 * Returns sample indexes, in order, not including the first or last sample.
 */
export function climbPivots(altitude: (number | null)[], thresholdM: number): number[] {
  const pivots: number[] = []
  let dir: 0 | 1 | -1 = 0       // 1 climbing, -1 descending, 0 not yet known
  let hi = -1                   // the highest and lowest points of the current leg
  let lo = -1
  let first = -1                // the first sample with data: never a turning point
  for (let i = 0; i < altitude.length; i++) {
    const v = altitude[i]
    if (v == null) continue
    if (hi < 0) { hi = lo = first = i; continue }
    if (v > altitude[hi]!) hi = i
    if (v < altitude[lo]!) lo = i
    if (dir >= 0 && altitude[hi]! - v >= thresholdM) {
      // Came down far enough from the high point: it was a summit
      if (hi !== first) pivots.push(hi)
      dir = -1
      lo = i
    } else if (dir <= 0 && v - altitude[lo]! >= thresholdM) {
      // Came up far enough from the low point: it was a valley
      if (lo !== first) pivots.push(lo)
      dir = 1
      hi = i
    }
  }
  const last = altitude.length - 1
  return pivots.filter(i => i > 0 && i < last)
}

/** The sample index where each whole kilometre after the first begins. */
export function kmStarts(s: Streams): number[] {
  const d = s.distance
  if (!d) return []
  const out: number[] = []
  for (let i = 1; i < d.length; i++) {
    if (d[i] >= (out.length + 1) * 1000) out.push(i)
  }
  return out
}

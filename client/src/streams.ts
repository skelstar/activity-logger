// Pure helpers for Strava activity streams: pace, splits, axis ticks, formatting.

export interface Streams {
  time: number[]                // seconds since start, one per sample
  distance: number[] | null     // metres
  heartrate: number[] | null    // bpm
  velocity: number[] | null     // m/s (Strava's velocity_smooth)
  altitude: number[] | null     // metres above sea level
  latlng: [number, number][] | null   // GPS track; null for treadmill / indoor
}

// Slower than this counts as stopped: pace is left blank rather than plotting
// a spike towards infinity (0.8 m/s is about 21 min/km).
const MIN_MOVING_SPEED = 0.8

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

export interface Split {
  label: string        // "1", "2", … or "0.43" for a final partial km
  distance: number     // metres covered in this split
  time: number         // elapsed seconds, stops included
  pace: number         // seconds per km
  avgHr: number | null
}

/** Per-km splits using elapsed time. A final partial split under 50 m is dropped. */
export function kmSplits(s: Streams): Split[] {
  const { time, distance, heartrate } = s
  if (!distance || distance.length < 2) return []
  const out: Split[] = []
  let start = 0
  const push = (end: number, label: string) => {
    const d = distance[end] - distance[start]
    const t = time[end] - time[start]
    let hr: number | null = null
    if (heartrate) {
      let sum = 0
      for (let i = start + 1; i <= end; i++) sum += heartrate[i]
      hr = end > start ? sum / (end - start) : null
    }
    out.push({ label, distance: d, time: t, pace: d > 0 ? t / (d / 1000) : 0, avgHr: hr })
    start = end
  }
  for (let i = 1; i < distance.length; i++) {
    if (distance[i] >= (out.length + 1) * 1000) push(i, String(out.length + 1))
  }
  const last = distance.length - 1
  const rest = distance[last] - distance[start]
  if (rest >= 50) push(last, (rest / 1000).toFixed(2))
  return out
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
}

/**
 * Cut the activity at the given sample indexes (each one starts a new
 * segment) and measure each piece the same way as kmSplits.
 */
export function segmentsAt(s: Streams, starts: number[]): Segment[] {
  const { time, distance, heartrate } = s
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
    })
  }
  return out
}

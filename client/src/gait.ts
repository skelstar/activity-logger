// Split an activity into running, walking and stopped sections from its cadence.

import { MIN_MOVING_SPEED, Segment, Streams, rollingMean, segmentsAt } from './streams'

export type Gait = 'run' | 'walk' | 'stop'
export const GAITS: Gait[] = ['run', 'walk', 'stop']
export const GAIT_WORDS: Record<Gait, string> = { run: 'Run', walk: 'Walk', stop: 'Stopped' }

export interface GaitSegment extends Segment {
  gait: Gait
  cadence: number | null        // average steps per minute while moving
}

// Cadence is averaged over this window, and a section shorter than the minimum
// is absorbed into its neighbour, so a few odd steps don't make a new section
const CADENCE_WINDOW_SEC = 10
const MIN_SECTION_SEC = 10

/**
 * Sections of the activity, in order. Steps per minute at or above `cutoff`
 * is running, below it is walking. Empty without a cadence stream.
 */
export function gaitSegments(s: Streams, cutoff: number): GaitSegment[] {
  const { time, distance, velocity, cadence } = s
  const last = time.length - 1
  if (!cadence || last < 1) return []

  // As in segmentsAt, sample i stands for the interval from i - 1 to i
  const stopped = time.map((t, i) => {
    if (velocity && velocity[i] < MIN_MOVING_SPEED) return true
    // A long gap with no ground covered is a paused watch
    const gap = i > 0 ? t - time[i - 1] : 0
    return !!distance && gap > MIN_SECTION_SEC && (distance[i] - distance[i - 1]) / gap < MIN_MOVING_SPEED
  })
  // Strava counts one leg's steps: double it. Zero while moving is a dropout.
  const spm = cadence.map((c, i) => (!stopped[i] && c > 0 ? c * 2 : null))
  const smoothed = rollingMean(spm, time, CADENCE_WINDOW_SEC)

  // Consecutive intervals of the same gait; start is the sample they begin at
  const sections: { gait: Gait; start: number; end: number }[] = []
  for (let i = 1; i <= last; i++) {
    const v = smoothed[i]
    const gait: Gait = stopped[i] ? 'stop' : v != null && v >= cutoff ? 'run' : 'walk'
    const prev = sections[sections.length - 1]
    if (prev && prev.gait === gait) prev.end = i
    else sections.push({ gait, start: i - 1, end: i })
  }

  // Absorb short sections, shortest first, into the longer neighbour
  const duration = (k: number) => time[sections[k].end] - time[sections[k].start]
  while (sections.length > 1) {
    let k = 0
    for (let j = 1; j < sections.length; j++) if (duration(j) < duration(k)) k = j
    if (duration(k) >= MIN_SECTION_SEC) break
    const into = k === 0 ? 1 : k === sections.length - 1 ? k - 1 : duration(k - 1) >= duration(k + 1) ? k - 1 : k + 1
    sections[k].gait = sections[into].gait
    // Join it with whichever neighbours now match
    for (let j = Math.min(k + 1, sections.length - 1); j >= Math.max(k, 1); j--) {
      if (sections[j].gait !== sections[j - 1].gait) continue
      sections[j - 1].end = sections[j].end
      sections.splice(j, 1)
    }
  }

  return segmentsAt(s, sections.slice(1).map(x => x.start)).map((sg, k) => {
    let sum = 0
    let n = 0
    for (let i = sg.startIndex + 1; i <= sg.endIndex; i++) {
      const v = spm[i]
      if (v != null) { sum += v; n++ }
    }
    return { ...sg, gait: sections[k].gait, cadence: n ? sum / n : null }
  })
}

export interface GaitTotal {
  gait: Gait
  time: number                  // seconds
  distance: number | null       // metres
}

/** Time and distance spent in each gait, leaving out any that never happens. */
export function gaitTotals(segments: GaitSegment[]): GaitTotal[] {
  return GAITS.flatMap(gait => {
    const own = segments.filter(sg => sg.gait === gait)
    if (!own.length) return []
    return [{
      gait,
      time: own.reduce((sum, sg) => sum + sg.time, 0),
      distance: own[0].distance != null ? own.reduce((sum, sg) => sum + sg.distance!, 0) : null,
    }]
  })
}

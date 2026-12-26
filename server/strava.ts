import { Router, Request, Response } from 'express'
import { randomBytes } from 'crypto'
import type { TokenStore } from './db.js'

const SESSION_COOKIE = 'session'
const STATE_COOKIE = 'strava_state'
const SESSION_MAX_AGE_MS = 1000 * 60 * 60 * 24 * 365
const REFRESH_MARGIN_MS = 60_000

class NotConnectedError extends Error {}
class StravaApiError extends Error {
  constructor(readonly status: number) { super(`Strava API error: ${status}`) }
}

const STREAM_KEYS = ['time', 'distance', 'heartrate', 'velocity_smooth', 'altitude', 'latlng', 'cadence'] as const
type StreamKey = typeof STREAM_KEYS[number]

interface TokenResponse {
  access_token: string
  refresh_token: string
  expires_at: number
  athlete?: { id: number; firstname?: string }
}

interface StravaSummary {
  id: number
  name: string
  start_date_local: string
  sport_type?: string
  average_heartrate?: number
  max_heartrate?: number
  moving_time?: number
  total_elevation_gain?: number
}

interface StravaLap {
  name: string
  start_index: number
  end_index: number
  distance: number
  elapsed_time: number
  moving_time: number
  average_heartrate?: number
  max_heartrate?: number
}

export function createStravaRouter(store: TokenStore, opts: { publicUrl: string }): Router {
  const router = Router()
  const secure = opts.publicUrl.startsWith('https://')
  const redirectUri = `${opts.publicUrl}/api/strava/callback`
  const cookieBase = { httpOnly: true, sameSite: 'lax', secure } as const

  const credentials = () => {
    const { STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET } = process.env
    if (!STRAVA_CLIENT_ID || !STRAVA_CLIENT_SECRET) {
      throw new Error('Strava credentials not configured (STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET)')
    }
    return { clientId: STRAVA_CLIENT_ID, clientSecret: STRAVA_CLIENT_SECRET }
  }

  const tokenRequest = async (params: Record<string, string>): ReturnType<typeof fetch> => {
    const { clientId, clientSecret } = credentials()
    return fetch('https://www.strava.com/oauth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, ...params }),
    })
  }

  const sessionAthleteId = (req: Request): number | null => {
    const raw = req.signedCookies?.[SESSION_COOKIE]
    const id = typeof raw === 'string' ? parseInt(raw, 10) : NaN
    return Number.isFinite(id) ? id : null
  }

  async function getAccessToken(athleteId: number): Promise<string> {
    const row = store.get(athleteId)
    if (!row) throw new NotConnectedError()
    if (Date.now() < row.expires_at * 1000 - REFRESH_MARGIN_MS) return row.access_token

    const res = await tokenRequest({ grant_type: 'refresh_token', refresh_token: row.refresh_token })
    if (res.status === 400 || res.status === 401) {
      store.delete(athleteId)
      throw new NotConnectedError()
    }
    if (!res.ok) throw new Error(`Strava token refresh failed: ${res.status}`)
    const data = await res.json() as TokenResponse
    store.upsert({
      athlete_id: athleteId,
      firstname: row.firstname,
      refresh_token: data.refresh_token,
      access_token: data.access_token,
      expires_at: data.expires_at,
    })
    return data.access_token
  }

  router.get('/login', (_req: Request, res: Response) => {
    try {
      const { clientId } = credentials()
      const state = randomBytes(16).toString('hex')
      res.cookie(STATE_COOKIE, state, { ...cookieBase, maxAge: 10 * 60 * 1000, signed: true })
      const url = new URL('https://www.strava.com/oauth/authorize')
      url.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        approval_prompt: 'auto',
        // profile:read_all is for the athlete's heart rate zones; the app works without it
        scope: 'activity:read_all,profile:read_all',
        state,
      }).toString()
      res.redirect(url.toString())
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Unknown error' })
    }
  })

  router.get('/callback', async (req: Request, res: Response) => {
    const { code, state, scope, error } = req.query as Record<string, string | undefined>
    const expectedState = req.signedCookies?.[STATE_COOKIE]
    res.clearCookie(STATE_COOKIE, cookieBase)

    if (error) { res.redirect('/?strava=denied'); return }
    if (!code || !state || !expectedState || state !== expectedState) {
      res.redirect('/?strava=error')
      return
    }
    // The user can untick the activity permission on Strava's consent screen
    if (!scope?.split(',').some(s => s.startsWith('activity:read'))) {
      res.redirect('/?strava=scope')
      return
    }

    try {
      const tokenRes = await tokenRequest({ grant_type: 'authorization_code', code })
      if (!tokenRes.ok) { res.redirect('/?strava=error'); return }
      const data = await tokenRes.json() as TokenResponse
      if (!data.athlete?.id) { res.redirect('/?strava=error'); return }
      store.upsert({
        athlete_id: data.athlete.id,
        firstname: data.athlete.firstname ?? null,
        refresh_token: data.refresh_token,
        access_token: data.access_token,
        expires_at: data.expires_at,
      })
      res.cookie(SESSION_COOKIE, String(data.athlete.id), { ...cookieBase, maxAge: SESSION_MAX_AGE_MS, signed: true })
      res.redirect('/')
    } catch {
      res.redirect('/?strava=error')
    }
  })

  router.get('/me', (req: Request, res: Response) => {
    const id = sessionAthleteId(req)
    const row = id != null ? store.get(id) : undefined
    res.json({ connected: !!row, firstname: row?.firstname ?? null })
  })

  router.post('/logout', (req: Request, res: Response) => {
    const id = sessionAthleteId(req)
    if (id != null) store.delete(id)
    res.clearCookie(SESSION_COOKIE, cookieBase)
    res.json({ ok: true })
  })

  // GET a Strava API path for the session's athlete. A 401 from Strava means
  // the athlete revoked access, so their tokens are dropped.
  // With keepTokensOn401, a 401 is thrown as StravaApiError instead: Strava
  // also answers 401 when a token merely lacks an optional scope.
  async function stravaGet<T>(athleteId: number, path: string, opts: { keepTokensOn401?: boolean } = {}): Promise<T> {
    const token = await getAccessToken(athleteId)
    const r = await fetch(`https://www.strava.com/api/v3${path}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (r.status === 401 && !opts.keepTokensOn401) {
      store.delete(athleteId)
      throw new NotConnectedError()
    }
    if (!r.ok) throw new StravaApiError(r.status)
    return await r.json() as T
  }

  const sendError = (res: Response, err: unknown) => {
    if (err instanceof NotConnectedError) { res.status(401).json({ error: 'not_connected' }); return }
    if (err instanceof StravaApiError) {
      res.status(err.status === 404 ? 404 : 502).json({ error: `Strava API error: ${err.status}` })
      return
    }
    res.status(500).json({ error: err instanceof Error ? err.message : 'Unknown error' })
  }

  router.get('/activities', async (req: Request, res: Response) => {
    const athleteId = sessionAthleteId(req)
    if (athleteId == null) { res.status(401).json({ error: 'not_connected' }); return }
    try {
      const page = Math.max(1, parseInt(String(req.query.page ?? '1'), 10) || 1)
      const perPage = Math.min(50, Math.max(1, parseInt(String(req.query.per_page ?? '15'), 10) || 15))
      const activities = await stravaGet<StravaSummary[]>(
        athleteId, `/athlete/activities?page=${page}&per_page=${perPage}`,
      )
      res.json({
        activities: activities.map(a => ({
          id: a.id,
          name: a.name,
          date: a.start_date_local.slice(0, 10),
          type: a.sport_type ?? null,
          avg_hr: a.average_heartrate ?? null,
          max_hr: a.max_heartrate ?? null,
          moving_time: a.moving_time ?? null,
          vert: a.total_elevation_gain ?? null,
        })),
        hasMore: activities.length === perPage,
      })
    } catch (err) {
      sendError(res, err)
    }
  })

  // The athlete's current heart rate zones, as set in Strava. Needs the
  // profile:read_all scope, which athletes who connected before it was
  // requested don't have: they get needsReconnect instead of an error.
  router.get('/zones', async (req: Request, res: Response) => {
    const athleteId = sessionAthleteId(req)
    if (athleteId == null) { res.status(401).json({ error: 'not_connected' }); return }
    try {
      const zones = await stravaGet<{ heart_rate?: { zones?: { min: number; max: number }[] } }>(
        athleteId, '/athlete/zones', { keepTokensOn401: true },
      )
      res.json({ heartRate: zones.heart_rate?.zones ?? null, needsReconnect: false })
    } catch (err) {
      if (err instanceof StravaApiError && (err.status === 401 || err.status === 403)) {
        res.json({ heartRate: null, needsReconnect: true })
        return
      }
      sendError(res, err)
    }
  })

  // Per-sample data for one activity, for the HR / pace charts. Any stream the
  // activity lacks (no HR strap, no GPS) comes back as null.
  router.get('/activities/:id/streams', async (req: Request, res: Response) => {
    const athleteId = sessionAthleteId(req)
    if (athleteId == null) { res.status(401).json({ error: 'not_connected' }); return }
    if (!/^\d+$/.test(req.params.id)) { res.status(400).json({ error: 'invalid id' }); return }
    try {
      const streams = await stravaGet<Partial<Record<Exclude<StreamKey, 'latlng'>, { data: number[] }>> & { latlng?: { data: [number, number][] } }>(
        athleteId,
        `/activities/${req.params.id}/streams?keys=${STREAM_KEYS.join(',')}&key_by_type=true`,
      )
      res.json({
        time: streams.time?.data ?? [],
        distance: streams.distance?.data ?? null,
        heartrate: streams.heartrate?.data ?? null,
        velocity: streams.velocity_smooth?.data ?? null,
        altitude: streams.altitude?.data ?? null,
        latlng: streams.latlng?.data ?? null,
        cadence: streams.cadence?.data ?? null,
      })
    } catch (err) {
      sendError(res, err)
    }
  })

  // The activity's laps: one per press of the watch's lap button, or per
  // auto-lap. An activity with no lap presses has a single lap covering it all.
  // startIndex / endIndex point into the full-resolution streams above.
  router.get('/activities/:id/laps', async (req: Request, res: Response) => {
    const athleteId = sessionAthleteId(req)
    if (athleteId == null) { res.status(401).json({ error: 'not_connected' }); return }
    if (!/^\d+$/.test(req.params.id)) { res.status(400).json({ error: 'invalid id' }); return }
    try {
      const laps = await stravaGet<StravaLap[]>(athleteId, `/activities/${req.params.id}/laps`)
      res.json({
        laps: laps.map(l => ({
          name: l.name,
          startIndex: l.start_index,
          endIndex: l.end_index,
          distance: l.distance,
          elapsedTime: l.elapsed_time,
          movingTime: l.moving_time,
          avgHr: l.average_heartrate ?? null,
          maxHr: l.max_heartrate ?? null,
        })),
      })
    } catch (err) {
      sendError(res, err)
    }
  })

  return router
}

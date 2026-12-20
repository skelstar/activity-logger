import { useState, useEffect, useRef } from 'react'
// @ts-ignore: allow importing CSS without type declarations
import './App.css'
import { RangeSlider } from './RangeSlider'
import { ActivityPage } from './ActivityPage'

const DEFAULT_ROUTES = ['Tip Track Commute', 'Waimapihi', 'Fenceline']
const HR_DEFAULT_MIN = 120
const HR_DEFAULT_MAX = 160
const TERRAINS = ['trail', 'road', 'track', 'treadmill'] as const
const ACTIVITIES = ['walk', 'power-walk', 'run'] as const
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

type Terrain = typeof TERRAINS[number]
type Activity = typeof ACTIVITIES[number]
type DateOption = 'today' | 'yesterday' | 'custom'

interface FormState {
  activity: Activity | null
  date: DateOption
  dateCustom: string
  route: string
  routeOther: string
  duration: string
  vert: string
  terrain: Terrain
  avgHr: string
  maxHr: string
  notes: string
}

interface ActivityJSON {
  activity: Activity | null
  date: string
  route: string
  duration: string
  vert: number | null
  terrain: string
  avg_hr: number | null
  max_hr: number | null
  notes: string
}

function getDayLabel(dateStr: string): string {
  const today = new Date()
  if (dateStr === 'today') return `today (${DAYS[today.getDay()]})`
  if (dateStr === 'yesterday') {
    const d = new Date(today)
    d.setDate(d.getDate() - 1)
    return `yesterday (${DAYS[d.getDay()]})`
  }
  if (!dateStr) return 'today'
  const d = new Date(dateStr + 'T12:00:00')
  return isNaN(d.getTime()) ? dateStr : `on ${dateStr} (${DAYS[d.getDay()]})`
}

function getISODate(dateStr: string): string {
  const today = new Date()
  if (!dateStr || dateStr === 'today') return today.toISOString().split('T')[0]
  if (dateStr === 'yesterday') {
    const d = new Date(today)
    d.setDate(d.getDate() - 1)
    return d.toISOString().split('T')[0]
  }
  return dateStr
}

type ResolvedFormState = Omit<FormState, 'date'> & { date: string }

function toText(form: ResolvedFormState): string {
  const route = form.route === 'other' ? form.routeOther : form.route
  const terrain = form.terrain
    ? form.terrain.charAt(0).toUpperCase() + form.terrain.slice(1)
    : ''
  const lines: string[] = []

  const outing = form.activity ? `for a ${form.activity}` : 'out'
  lines.push(`I went ${outing} ${getDayLabel(form.date)}`)
  if (route) lines.push(`Route: ${route}`)

  const dv = [form.duration, form.vert ? `${form.vert}m` : ''].filter(Boolean)
  if (dv.length) lines.push(`Duration: ${dv.join(' / ')}`)

  if (terrain) lines.push(`Terrain: ${terrain}`)

  const hr = [
    form.avgHr ? `${form.avgHr} bpm avg` : '',
    form.maxHr ? `${form.maxHr} bpm max` : '',
  ].filter(Boolean)
  if (hr.length) lines.push(`HR: ${hr.join(' / ')}`)

  if (form.notes) {
    lines.push('Notes:')
    lines.push(form.notes.split('\n').map(l => `  ${l}`).join('\n'))
  }

  return lines.join('\n')
}

function toJSON(form: ResolvedFormState): ActivityJSON {
  const route = form.route === 'other' ? form.routeOther : form.route
  return {
    activity: form.activity,
    date: getISODate(form.date),
    route: route || '',
    duration: form.duration || '',
    vert: form.vert ? Number(form.vert) : null,
    terrain: form.terrain || '',
    avg_hr: form.avgHr ? Number(form.avgHr) : null,
    max_hr: form.maxHr ? Number(form.maxHr) : null,
    notes: form.notes || '',
  }
}

interface StravaActivity {
  id: number
  name: string
  date: string
  type: string | null
  avg_hr: number | null
  max_hr: number | null
  moving_time: number | null
  vert: number | null
}

// Top-level tools, shown as tabs above the main body. The selected tab is
// kept in the URL hash (#activity) so a reload stays on the same tab.
const PAGES = [
  { id: 'log', label: 'Log run' },
  { id: 'activity', label: 'Activity' },
] as const
type Page = typeof PAGES[number]['id']

function pageFromHash(): Page {
  const id = window.location.hash.slice(1)
  return PAGES.find(p => p.id === id)?.id ?? 'log'
}

const INITIAL: FormState = {
  activity: null,
  date: 'today',
  dateCustom: '',
  route: 'Tip Track Commute',
  routeOther: '',
  duration: '',
  vert: '',
  terrain: 'trail',
  avgHr: '',
  maxHr: '',
  notes: '',
}

export default function App() {
  const [page, setPage] = useState<Page>(pageFromHash)
  useEffect(() => {
    const onHash = () => setPage(pageFromHash())
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])
  const goTo = (p: Page) => {
    setPage(p)
    window.history.replaceState({}, '', p === 'log' ? window.location.pathname : `#${p}`)
  }
  const [form, setForm] = useState<FormState>(INITIAL)
  const [routes, setRoutes] = useState<string[]>(DEFAULT_ROUTES)
  const [copied, setCopied] = useState<'text' | 'json' | null>(null)
  const [tab, setTab] = useState<'text' | 'json'>('text')
  const [editedText, setEditedText] = useState<string | null>(null)
  const [editedJson, setEditedJson] = useState<string | null>(null)
  const previewRef = useRef<HTMLTextAreaElement>(null)

  // HR slider range: 120-160 by default, widened (never narrowed, so dragging
  // stays stable) in steps of 10 to fit values outside that range.
  const hrLow = Number(form.avgHr) || 132
  const hrHigh = Number(form.maxHr) || 148
  const [hrBounds, setHrBounds] = useState({ min: HR_DEFAULT_MIN, max: HR_DEFAULT_MAX })
  const hrMin = Math.min(hrBounds.min, Math.floor(Math.min(hrLow, hrHigh) / 10) * 10)
  const hrMax = Math.max(hrBounds.max, Math.ceil(Math.max(hrLow, hrHigh) / 10) * 10)
  useEffect(() => {
    setHrBounds(b => (b.min === hrMin && b.max === hrMax ? b : { min: hrMin, max: hrMax }))
  }, [hrMin, hrMax])
  const [stravaTitle, setStravaTitle] = useState<string | null>(null)
  const [stravaLoading, setStravaLoading] = useState(false)
  const [stravaError, setStravaError] = useState<string | null>(null)
  const [stravaOpen, setStravaOpen] = useState(false)
  const [stravaActivities, setStravaActivities] = useState<StravaActivity[]>([])
  const [stravaPage, setStravaPage] = useState(1)
  const [stravaHasMore, setStravaHasMore] = useState(false)
  const [version, setVersion] = useState<string | null>(null)
  const [stravaUser, setStravaUser] = useState<{ connected: boolean; firstname: string | null } | null>(null)

  useEffect(() => {
    fetch('/api/version')
      .then(r => r.json())
      .then((data: { version: string }) => setVersion(data.version))
      .catch(() => setVersion('dev'))
  }, [])

  useEffect(() => {
    fetch('/api/strava/me')
      .then(r => r.json())
      .then((data: { connected: boolean; firstname: string | null }) => setStravaUser(data))
      .catch(() => setStravaUser({ connected: false, firstname: null }))

    const result = new URLSearchParams(window.location.search).get('strava')
    if (result) {
      const messages: Record<string, string> = {
        denied: 'Strava connection was cancelled.',
        scope: 'Activity access was not granted. Please tick "View data about your private activities" when connecting.',
        error: 'Could not connect to Strava. Please try again.',
      }
      if (messages[result]) setStravaError(messages[result])
      window.history.replaceState({}, '', window.location.pathname)
    }
  }, [])

  useEffect(() => {
    fetch('/api/routes')
      .then(r => r.json())
      .then((data: string[]) => setRoutes(data))
      .catch(() => {})
  }, [])

  const set = <K extends keyof FormState>(field: K, value: FormState[K]) =>
    setForm(f => ({ ...f, [field]: value }))

  const effectiveDate = form.date === 'custom' ? form.dateCustom : form.date
  const formData: ResolvedFormState = { ...form, date: effectiveDate }
  const textOut = toText(formData)
  const jsonOut = JSON.stringify(toJSON(formData), null, 2)
  const displayText = editedText ?? textOut
  const displayJson = editedJson ?? jsonOut

  useEffect(() => {
    const el = previewRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [displayText, displayJson, tab, page])

  const copy = async (type: 'text' | 'json') => {
    await navigator.clipboard.writeText(type === 'text' ? displayText : displayJson)
    setCopied(type)
    setTimeout(() => setCopied(null), 2000)
  }

  const saveCustomRoute = async () => {
    if (!form.routeOther.trim()) return
    const res = await fetch('/api/routes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: form.routeOther.trim() }),
    })
    if (res.ok) {
      const { routes: updated } = (await res.json()) as { routes: string[] }
      setRoutes(updated)
      set('route', form.routeOther.trim())
      set('routeOther', '')
    }
  }

  const loadStravaPage = async (page: number) => {
    setStravaLoading(true)
    setStravaError(null)
    try {
      const res = await fetch(`/api/strava/activities?page=${page}`)
      const data = await res.json() as { activities?: StravaActivity[]; hasMore?: boolean; error?: string }
      if (res.status === 401) {
        setStravaUser({ connected: false, firstname: null })
        setStravaOpen(false)
        setStravaActivities([])
        setStravaError('Strava connection expired. Please reconnect.')
        return
      }
      if (!res.ok || !data.activities) { setStravaError(data.error ?? 'Failed to fetch'); return }
      setStravaActivities(prev => page === 1 ? data.activities! : [...prev, ...data.activities!])
      setStravaHasMore(data.hasMore ?? false)
      setStravaPage(page)
    } catch {
      setStravaError('Could not reach server')
    } finally {
      setStravaLoading(false)
    }
  }

  const openStravaPicker = () => {
    setStravaError(null)
    setStravaOpen(true)
    if (!stravaActivities.length) loadStravaPage(1)
  }

  const disconnectStrava = async () => {
    await fetch('/api/strava/logout', { method: 'POST' }).catch(() => {})
    setStravaUser({ connected: false, firstname: null })
    setStravaActivities([])
    setStravaTitle(null)
  }

  const applyStravaActivity = (a: StravaActivity) => {
    setStravaTitle(a.name)
    if (a.date) {
      set('date', 'custom')
      set('dateCustom', a.date)
    }
    if (a.avg_hr != null) set('avgHr', String(Math.round(a.avg_hr)))
    if (a.max_hr != null) set('maxHr', String(Math.round(a.max_hr)))
    if (a.vert != null) set('vert', String(Math.round(a.vert)))
    if (a.moving_time != null) {
      const h = Math.floor(a.moving_time / 3600)
      const m = Math.floor((a.moving_time % 3600) / 60)
      set('duration', h > 0 ? `${h}h${m}m` : `${m}m`)
    }
    setStravaOpen(false)
  }

  return (
    <div className="app">
      <header className="header">
        <div className="header-inner">
        <div className="header-row">
          <div className="header-left">
            <img src="/logo.png" alt="Activity Logger logo" className="header-logo" />
            <div>
              <h1 className="header-title">Activity Logger</h1>
              <p className="header-sub">Log a run</p>
              {version && <span className="version-badge">{version}</span>}
            </div>
          </div>
          <div className="header-right">
            {stravaUser?.connected ? (
              <>
                {page === 'log' && (
                  <button className="strava-btn" onClick={openStravaPicker}>
                    Get from Strava
                  </button>
                )}
                <button className="strava-link" onClick={disconnectStrava}>
                  Disconnect{stravaUser.firstname ? ` (${stravaUser.firstname})` : ''}
                </button>
              </>
            ) : stravaUser && (
              <a className="strava-btn strava-connect" href="/api/strava/login">
                Connect with Strava
              </a>
            )}
          </div>
        </div>
        </div>
      </header>

      <nav className="page-tabs" role="tablist">
        {PAGES.map(p => (
          <button
            key={p.id}
            role="tab"
            aria-selected={page === p.id}
            className={`page-tab ${page === p.id ? 'active' : ''}`}
            onClick={() => goTo(p.id)}
          >
            {p.label}
          </button>
        ))}
      </nav>

      {page === 'activity' && (
        <div className="layout">
          {stravaUser?.connected ? (
            <ActivityPage
              onDisconnected={() => {
                setStravaUser({ connected: false, firstname: null })
                setStravaError('Strava connection expired. Please reconnect.')
              }}
            />
          ) : stravaUser && (
            <div className="card placeholder">
              <h2 className="placeholder-title">Activity</h2>
              <p className="placeholder-text">
                Connect with Strava to see heart rate and pace charts for your activities.
              </p>
            </div>
          )}
        </div>
      )}

      {page === 'log' && <>
      {stravaOpen && (
        <div className="strava-modal-backdrop" onClick={() => setStravaOpen(false)}>
          <div className="strava-modal" onClick={e => e.stopPropagation()}>
            <div className="strava-modal-head">
              <h2>Choose an activity</h2>
              <button className="strava-modal-close" onClick={() => setStravaOpen(false)} aria-label="Close">×</button>
            </div>
            {stravaError && <div className="strava-modal-error">{stravaError}</div>}
            <ul className="strava-list">
              {stravaActivities.map(a => (
                <li key={a.id}>
                  <button className="strava-item" onClick={() => applyStravaActivity(a)}>
                    <span className="strava-item-name">{a.name}</span>
                    <span className="strava-item-meta">
                      {a.date}{a.type ? ` · ${a.type}` : ''}{a.moving_time != null ? ` · ${Math.round(a.moving_time / 60)}m` : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
            {stravaLoading && <div className="strava-modal-status">Loading…</div>}
            {!stravaLoading && stravaHasMore && (
              <button className="strava-more" onClick={() => loadStravaPage(stravaPage + 1)}>Load more</button>
            )}
          </div>
        </div>
      )}

      {stravaError && !stravaOpen && (
        <div className="strava-page-error">{stravaError}</div>
      )}

      {stravaTitle && (
        <div className="activity-title">{stravaTitle}</div>
      )}

      <div className="layout">
        <form className="form card" onSubmit={e => e.preventDefault()}>

          {/* Activity */}
          <div className="field">
            <label className="label">Activity</label>
            <div className="pill-group activity-pills">
              {ACTIVITIES.map(a => (
                <button
                  key={a}
                  type="button"
                  className={`pill ${form.activity === a ? 'active' : ''}`}
                  aria-pressed={form.activity === a}
                  onClick={() => set('activity', a)}
                >
                  {a.charAt(0).toUpperCase() + a.slice(1)}
                </button>
              ))}
            </div>
          </div>

          {/* Date */}
          <div className="field">
            <label className="label">Date</label>
            <div className="pill-group">
              {(['today', 'yesterday', 'custom'] as const).map(d => (
                <button
                  key={d}
                  type="button"
                  className={`pill ${form.date === d ? 'active' : ''}`}
                  onClick={() => set('date', d)}
                >
                  {d === 'today' ? 'Today' : d === 'yesterday' ? 'Yesterday' : 'Custom'}
                </button>
              ))}
            </div>
            {form.date === 'custom' && (
              <input
                className="input mt"
                type="date"
                value={form.dateCustom}
                onChange={e => set('dateCustom', e.target.value)}
              />
            )}
          </div>

          {/* Route */}
          <div className="field">
            <label className="label">Route</label>
            <select
              className="input"
              value={form.route}
              onChange={e => set('route', e.target.value)}
            >
              {routes.map(r => <option key={r} value={r}>{r}</option>)}
              <option value="other">Other…</option>
            </select>
            {form.route === 'other' && (
              <div className="other-row mt">
                <input
                  className="input"
                  type="text"
                  placeholder="Route name"
                  value={form.routeOther}
                  onChange={e => set('routeOther', e.target.value)}
                />
                <button type="button" className="save-btn" onClick={saveCustomRoute}>
                  Save
                </button>
              </div>
            )}
          </div>

          {/* Duration + Vert */}
          <div className="row-2">
            <div className="field">
              <label className="label">Duration</label>
              <input
                className="input"
                type="text"
                placeholder="1h52m"
                value={form.duration}
                onChange={e => set('duration', e.target.value)}
              />
            </div>
            <div className="field">
              <label className="label">Vert (m)</label>
              <input
                className="input"
                type="number"
                placeholder="620"
                value={form.vert}
                onChange={e => set('vert', e.target.value)}
              />
            </div>
          </div>

          {/* Terrain */}
          <div className="field">
            <label className="label">Terrain</label>
            <div className="pill-group">
              {TERRAINS.map(t => (
                <button
                  key={t}
                  type="button"
                  className={`pill ${form.terrain === t ? 'active' : ''}`}
                  onClick={() => set('terrain', t)}
                >
                  {t.charAt(0).toUpperCase() + t.slice(1)}
                </button>
              ))}
            </div>
          </div>

          {/* Heart Rate */}
          <div className="hr-box">
            <div className="hr-box-title">Heartrate</div>
            <div className="hr-values">
              {(['avgHr', 'maxHr'] as const).map((key, i) => {
                const val = Number(form[key]) || (key === 'avgHr' ? 132 : 148)
                const pct = ((val - hrMin) / (hrMax - hrMin)) * 100
                // Keep labels inside the box when a value sits near either end
                const left = Math.max(12, Math.min(88, pct))
                return (
                  <div key={key} className="hr-handle-label" style={{ left: `${left}%` }}>
                    <span className="slider-value">{i === 0 ? 'AVG' : 'MAX'} [{form[key]}]</span>
                  </div>
                )
              })}
            </div>
            <RangeSlider
              min={hrMin}
              max={hrMax}
              low={hrLow}
              high={hrHigh}
              onChange={(low, high) => { set('avgHr', String(low)); set('maxHr', String(high)) }}
            />
          </div>

          {/* Notes */}
          <div className="field">
            <label className="label">Notes</label>
            <textarea
              className="input textarea"
              rows={1}
              placeholder="Anything else worth noting…"
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
              onInput={e => {
                const el = e.currentTarget
                el.style.height = 'auto'
                el.style.height = `${el.scrollHeight}px`
              }}
            />
          </div>

        </form>

        {/* Preview */}
        <div className="preview card">
          <div className="preview-header">
            <div className="tabs">
              <button
                className={`tab ${tab === 'text' ? 'active' : ''}`}
                onClick={() => setTab('text')}
              >
                Text
              </button>
              <button
                className={`tab ${tab === 'json' ? 'active' : ''}`}
                onClick={() => setTab('json')}
              >
                JSON
              </button>
            </div>
          </div>
          <textarea
            ref={previewRef}
            className="preview-body"
            value={tab === 'text' ? displayText : displayJson}
            onChange={e => {
              if (tab === 'text') setEditedText(e.target.value)
              else setEditedJson(e.target.value)
            }}
          />
          <div className="preview-actions">
            <button
              className="copy-btn primary"
              disabled={tab === 'text' && !form.activity}
              onClick={() => copy(tab)}
            >
              {copied === tab ? '✓ Copied!' : `Copy ${tab === 'text' ? 'Text' : 'JSON'}`}
            </button>
            <button
              className="copy-btn ghost"
              onClick={() => {
                if (tab === 'text') setEditedText(null)
                else setEditedJson(null)
              }}
            >
              Reset
            </button>
          </div>
        </div>
      </div>
      </>}
      <footer className="powered-by">Powered by Strava</footer>
    </div>
  )
}

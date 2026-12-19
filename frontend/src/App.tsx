import { lazy, Suspense, useEffect, useRef } from 'react'
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom'
import { LazyMotion, m } from 'framer-motion'
import {
  Activity,
  Bot,
  Boxes,
  CalendarClock,
  ChevronDown,
  CircleDot,
  FileText,
  GitBranch,
  History,
  LayoutDashboard,
  Mail,
  Menu,
  RefreshCw,
  ShieldCheck,
  Unplug,
  Wrench,
  X,
} from 'lucide-react'
import { ApiError, type RunSource } from './api/client'
import { useRuns, useSelection } from './data/useRuns'
import { date } from './data/metrics'
import { Badge } from './components/ui'
import { AgentActivity, Findings, Repairs, Timeline } from './pages/Investigation'
import { Recovery, MorningReport, EmailStatus } from './pages/Briefing'

// Keep Recharts out of empty history, connection errors, and non-overview deep links.
const Overview = lazy(async () => ({ default: (await import('./pages/Overview')).Overview }))

const loadAnimation = () => import('./animation').then((module) => module.default)

const pages = [
  ['/', 'Overview', LayoutDashboard, Overview],
  ['/agents', 'Agent Activity', Bot, AgentActivity],
  ['/findings', 'Findings', CircleDot, Findings],
  ['/repairs', 'Repairs', Wrench, Repairs],
  ['/timeline', 'Execution Timeline', Activity, Timeline],
  ['/recovery', 'Recovery', History, Recovery],
  ['/report', 'Morning Report', FileText, MorningReport],
  ['/email', 'Email Status', Mail, EmailStatus],
] as const
function Sidebar({ close }: { close?: () => void }) {
  const { link } = useSelection()
  return (
    <div className="sidebar">
      <div className="brand">
        <ShieldCheck size={30} />{' '}
        <span>
          CodeGuardian <b>AI</b>
        </span>
        {close && (
          <button className="icon-btn ml-auto" onClick={close} aria-label="Close navigation">
            <X />
          </button>
        )}
      </div>
      <nav aria-label="Main">
        {pages.map(([path, title, Icon], i) => (
          <div key={path}>
            {[0, 4, 6].includes(i) && (
              <p className="eyebrow">{i === 0 ? 'Workspace' : i === 4 ? 'Execution' : 'Reporting'}</p>
            )}
            <NavLink end to={link(path)} onClick={close} aria-label={title} title={title}>
              <Icon size={19} />
              <span>{title}</span>
            </NavLink>
          </div>
        ))}
      </nav>
      <div className="team">
        <Boxes size={21} />
        <div>
          <strong>Binary Bandits</strong>
          <p>Night Shift Hackathon</p>
        </div>
      </div>
    </div>
  )
}
function errorCopy(error: Error | null) {
  switch (error instanceof ApiError ? error.code : 'OFFLINE') {
    case 'INVALID_RUN_ID':
    case 'RUN_NOT_FOUND':
      return ['Run not found', 'Choose another run or return to the latest run.']
    case 'OFFLINE':
      return ['Backend unavailable', 'Could not load workflow data. Check the API connection and retry.']
    case 'DATA_UNAVAILABLE':
      return ['Run data unavailable', 'No reliable workflow evidence is available for this request.']
    case 'FORBIDDEN':
      return ['Access denied', 'Check the dashboard and API origins.']
    case 'INVALID_RESPONSE':
      return ['Unexpected API response', 'The data did not match the reporting contract.']
    default:
      return ['Request failed', 'The API could not complete the request.']
  }
}
export function App({ source }: { source?: RunSource }) {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const { selected, link, demo } = useSelection()
  const { history, run, loading, refreshing, refresh, error, updatedAt, id, unavailable, checkedAt } =
    useRuns(source)
  const drawer = useRef<HTMLDialogElement>(null)
  const main = useRef<HTMLElement>(null)
  const page = pages.find(([path]) => path === pathname)
  const [, title, , Page] = page ?? pages[0]
  useEffect(() => {
    document.title = `${title} · CodeGuardian AI`
    main.current?.focus()
    window.scrollTo(0, 0)
  }, [pathname, title])
  const [errorTitle, description] = errorCopy(error)
  return (
    <>
      <a className="skip" href="#content">
        Skip to dashboard
      </a>
      <aside>
        <Sidebar />
      </aside>
      <dialog ref={drawer} aria-label="Navigation">
        <Sidebar close={() => drawer.current?.close()} />
      </dialog>
      <div className="workspace">
        <header className="topbar">
          <div className="flex items-center gap-3">
            <button
              className="menu icon-btn"
              aria-label="Open navigation"
              onClick={() => drawer.current?.showModal()}
            >
              <Menu />
            </button>
            <h1>{page ? title : 'Page not found'}</h1>
          </div>
          <div className="tools">
            {history && history.length > 0 && (
              <div className="picker">
                <CalendarClock size={16} />
                <select
                  aria-label="Historical run"
                  value={selected}
                  onChange={(e) => navigate(link(pathname, e.target.value))}
                >
                  <option value="">Latest run</option>
                  {selected && !history.some((item) => item.workflowRunId === selected) && (
                    <option value={selected}>{selected}</option>
                  )}
                  {history.map((item) => (
                    <option key={item.workflowRunId} value={item.workflowRunId}>
                      {item.workflowRunId} · {date(item.startedAt)} · {item.mode}
                    </option>
                  ))}
                </select>
                <ChevronDown size={15} />
              </div>
            )}
            <button className="btn" onClick={refresh} disabled={refreshing}>
              <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
              {error ? 'Retry' : 'Refresh'}
            </button>
          </div>
        </header>
        <main id="content" ref={main} tabIndex={-1}>
          {demo && (
            <div className="notice">
              Demonstration data · Synthetic runs only{' '}
              <Link to={link(pathname, '', false)}>Exit demo · Return to API</Link>
            </div>
          )}
          {!demo && run?.mode === 'offline' && (
            <div className="notice">
              Persisted offline workflow · Synthetic repository, recorded execution
            </div>
          )}
          <div aria-live="polite" className="sr-only">
            {refreshing ? 'Refreshing' : error ? errorTitle : run ? 'Run loaded' : 'No runs'}
          </div>
          {!error && unavailable.length > 0 && (
            <div className="notice" role="alert">
              Unavailable: {unavailable.join(', ')}
              <button className="btn" onClick={refresh} disabled={refreshing}>
                Retry
              </button>
            </div>
          )}
          {!page ? (
            <Link className="jump" to={link('/')}>
              Return to Overview
            </Link>
          ) : loading ? (
            <div aria-label="Loading run" role="status" className="skeleton">
              <div />
              <div />
              <div />
              <div />
            </div>
          ) : run ? (
            <LazyMotion features={loadAnimation} strict>
              <m.div
                key={`${pathname}-${demo}-${id}`}
                initial={{ y: 5 }}
                animate={{ y: 0 }}
                transition={{ duration: 0.18 }}
                className="stack"
              >
                <div className="context">
                  <div className="flex flex-wrap items-center gap-3">
                    <strong>{run.repository ?? 'Repository unavailable'}</strong>
                    <span>
                      <GitBranch size={15} />
                      {run.branch ?? 'Branch unavailable'}
                    </span>
                    <code title={run.baseCommit}>{run.baseCommit.slice(0, 9)}</code>
                    {run.mode === 'live' && <span className="cyan">Live workflow</span>}
                  </div>
                  <Badge status={run.status} />
                </div>
                {run.endedAt === null && (
                  <div className="notice">
                    Unfinished run · Saved status does not confirm that the worker is still active.{' '}
                    {pathname !== '/recovery' && <Link to={link('/recovery')}>Inspect checkpoint</Link>}
                  </div>
                )}
                {run.status === 'partial' && (
                  <div className="notice">
                    Partial run · Some work was excluded or remains unresolved.{' '}
                    {pathname !== '/report' && <Link to={link('/report')}>Review report</Link>}
                  </div>
                )}
                {run.status === 'cancelled' && (
                  <div className="notice">Workflow cancelled · Only recorded results are shown.</div>
                )}
                {run.status === 'failed' && (
                  <div className="notice failure">
                    Workflow failed · Review the recorded events for the last completed step.
                    {pathname !== '/timeline' && <Link to={link('/timeline')}>Execution timeline</Link>}
                  </div>
                )}
                <Suspense
                  fallback={
                    <div role="status" className="panel muted">
                      Loading {title}…
                    </div>
                  }
                >
                  <Page run={run} />
                </Suspense>
                <footer>
                  <span>
                    Run · <code>{id}</code>
                  </span>
                  {import.meta.env.DEV && !demo && (
                    <Link className="jump" to={link(pathname, '', true)}>
                      Explore preview
                    </Link>
                  )}
                  {checkedAt && <span>API health checked {date(checkedAt)}</span>}
                  <span>Refreshed {date(updatedAt)}</span>
                </footer>
              </m.div>
            </LazyMotion>
          ) : (
            <section className="panel blank">
              {error ? <Unplug size={36} /> : <CalendarClock size={36} />}
              <h2>{error ? errorTitle : 'No workflow runs yet'}</h2>
              <p>{error ? description : 'Refresh after the first run is recorded.'}</p>
              {!error && checkedAt && (
                <span className="green">Reporting API connected · {date(checkedAt)}</span>
              )}
              {selected && (
                <Link className="jump" to={link(pathname, '')}>
                  Return to latest run
                </Link>
              )}
              {import.meta.env.DEV && !demo && (
                <Link className="btn" to={link(pathname, '', true)}>
                  Explore demonstration data
                </Link>
              )}
            </section>
          )}
          <p className="tagline">Autonomous overnight repository maintenance</p>
        </main>
      </div>
    </>
  )
}

import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { isMissingRpcMethod } from '@/lib/gateway-rpc'
import { withTimeout } from '@/lib/with-timeout'
import { $backgroundRunningSessionIds } from '@/store/composer-status'
import { $gateway, activeGatewayProfileKey, gatewayRouteState, isActivePrimary, primaryRosterBatchRoute } from '@/store/gateway'
import { $primaryGatewayRoute } from '@/store/gateway-primary-route'
import {
  $sessionsChangeTick,
  changeEventsAvailableForConnection,
  sessionsChangeNoticeForTick,
  sessionsNoticeMatchesOwner
} from '@/store/live-sync'
import {
  $liveWorkRoster,
  $liveWorkRosterRoutes,
  rosterSourceHasWork,
  setLiveWorkRosterRoutes,
  setLiveWorkRosterSource
} from '@/store/live-work-roster'
import { $portalProjectSessions } from '@/store/portal-projects'
import { $onBattery, batteryPollInterval } from '@/store/power'
import {
  $cronSessions,
  $gatewayState,
  $messagingSessions,
  $sessionOwnerHintsVersion,
  $sessions,
  $unlistedSessionOwnerRows,
  ownerLookupSessionRows
} from '@/store/session'
import { $delegatingSessionIds } from '@/store/session-dot-state'
import { ambientRequestFor } from '@/store/session-gone-latch'
import { isSessionOwnerRoute, requestForSessionProfile, type SessionOwnerScope } from '@/store/session-request-router'
import { $sessionTiles, knownOwnerForSession } from '@/store/session-states'
import type { SessionInfo } from '@/types/hermes'

const POLL_MS = 10_000
// When `change_events` is available, `sessions.changed` triggers a per-profile
// probe when a chat moves; idle open sources with no known live work only need
// a slow backstop to catch work started without touching state.db (or a missed event).
export const ROSTER_IDLE_BACKSTOP_MS = 120_000
export const ROSTER_SESSIONS_CHANGE_COALESCE_MS = 1_000
export const ROSTER_SESSIONS_CHANGE_MIN_GAP_MS = 5_000
// A closed socket whose last read showed work is re-dialed this often, not every tick.
const COLD_BUSY_MS = 60_000
// Window focus re-reads every source at most this often (alt-tab bursts).
const FOCUS_MIN_GAP_MS = 5_000
const MAX_BACKOFF_MS = 5 * 60_000
// Do not hold any read behind a slow capability hello / route lookup.
const BATCH_PLAN_MS = 1_000
const MAX_BATCH_PROFILES = 64

// Reserved key that no profile name or registry route key can produce.
const AMBIENT_SOURCE_KEY = '\0ambient'

const isWindowViewed = () => document.visibilityState === 'visible' && document.hasFocus()

interface RosterResult {
  sessions?: unknown[]
}

type RosterBatchResult = { results?: (RosterResult & { error?: unknown })[] }
type RosterRead = [key: string, source: RosterSource]

interface RosterSource {
  /** Stored ids of the rows this source answers for. */
  covers: string[]
  open: boolean
  owner: SessionOwnerScope
}

const routeOf = (owner: SessionOwnerScope) =>
  isSessionOwnerRoute(owner)
    ? gatewayRouteState(owner.connectionId, owner.profile)
    : gatewayRouteState(null, String(owner ?? ''))

function rowCoverIds(row: Pick<SessionInfo, '_lineage_ids' | '_lineage_root_id' | 'id'>): string[] {
  const ids = new Set<string>()

  if (row.id) {
    ids.add(row.id)
  }

  if (row._lineage_root_id) {
    ids.add(row._lineage_root_id)
  }

  for (const id of row._lineage_ids ?? []) {
    if (id) {
      ids.add(id)
    }
  }

  return [...ids]
}

function ownerForSidebarRow(row: SessionInfo): SessionOwnerScope {
  const connectionId = row.connection_id?.trim()
  const profile = row.profile?.trim()

  if (connectionId) {
    return { connectionId, profile: profile || 'default' }
  }

  if (profile) {
    return profile
  }

  return knownOwnerForSession(row.id, [row])
}

function addSourceCovers(
  sources: Map<string, RosterSource>, owner: SessionOwnerScope, ids: readonly string[], gateway: NonNullable<ReturnType<typeof $gateway.get>>
) {
  if (!owner || ids.length === 0) {
    return
  }

  const route = routeOf(owner)
  const key = sources.has(AMBIENT_SOURCE_KEY) && route.gateway === gateway ? AMBIENT_SOURCE_KEY : route.key
  const source = sources.get(key)

  if (source) {
    source.covers.push(...ids)
  } else {
    sources.set(key, { covers: [...ids], open: route.open, owner })
  }
}

/** Every backend the sidebar shows rows for (recents, cron, messaging and
 *  hydrated project-only rows alike), keyed by the socket a read would ride,
 *  so one backend is asked once however many spellings its owner has (the
 *  launch profile used to be asked three times a tick). The ambient socket
 *  answers for the active profile; a row owned by another profile (or
 *  connection) is asked on the route its own session RPCs take, so each
 *  backend only reports conversations stored in that profile. */
function rosterSources(gateway: NonNullable<ReturnType<typeof $gateway.get>>): Map<string, RosterSource> {
  // The ambient read carries no profile, so it shares a key only when it IS the
  // window primary answering for its own profile.
  const ambientKey = isActivePrimary() ? gatewayRouteState(null, activeGatewayProfileKey()).key : AMBIENT_SOURCE_KEY
  const sources = new Map<string, RosterSource>([[ambientKey, { covers: [], open: true, owner: undefined }]])

  // One row list per tick, each owner resolved against its own row: resolving
  // through the whole list per row made a tick O(rows²). Every non-local row
  // is stamped with `connection_id` at the response boundary, while primary-pool
  // rows carry only `profile` (`session-owner-stamp.ts`); read those explicit
  // stamps directly so a retained bare-ID hint or tile for another connection
  // never hijacks roster coverage.
  for (const row of ownerLookupSessionRows()) {
    addSourceCovers(sources, ownerForSidebarRow(row), rowCoverIds(row), gateway)
  }

  // Hydrated project-only sidebar rows live in `$portalProjectSessions` rather
  // than `$sessions`. Use only hydrated, owner-stamped rows (cache keys
  // normalize `local` to null, so unhydrated membership entries cannot
  // distinguish local from a remote primary).
  for (const entry of Object.values($portalProjectSessions.get())) {
    for (const row of entry.sessions ?? []) {
      addSourceCovers(sources, ownerForSidebarRow(row), rowCoverIds(row), gateway)
    }
  }

  return sources
}

function syncRosterRoutes(sources: Map<string, RosterSource>) {
  const routes: Record<string, readonly string[]> = {}

  for (const [key, source] of sources) {
    routes[key] = source.covers
  }

  setLiveWorkRosterRoutes(routes)
}

/** App-level hydration of `$liveWorkRoster` (sidebar rows not on screen, and
 *  every row after a reload / socket reconnect): one read on each socket on
 *  connect and window focus. Idle sources use change events and a slow backstop;
 *  busy sources keep the fast cadence. Multiplexed profiles
 *  batch when the socket advertised support; dedicated sockets stay independent.
 *  Interval ticks are passive: after a source's first read on this connection
 *  they read only sockets already open, plus a closed one whose last read showed
 *  work once a minute (so finished work clears without re-dialing every tick).
 *  A backend without the RPC stops; any other failure backs off and retries. */
export function useLiveWorkRoster() {
  const gateway = useStore($gateway)
  const gatewayState = useStore($gatewayState)
  // Route keys (`primary:<profile>`, `ambient`) name a socket, not a backend:
  // a soft re-home of the primary must start over, even while the foreground
  // socket (a secondary) stays open, or old buckets and stops outlive it.
  const { connectionId: primaryConnection, mode: primaryMode } = useStore($primaryGatewayRoute)

  useEffect(() => {
    // Counts from a dropped socket or a previous primary are unverified; the
    // (re)connect re-reads them.
    $liveWorkRoster.set({})
    $liveWorkRosterRoutes.set({})

    if (gatewayState !== 'open' || !gateway) {
      return
    }

    const ambient = ambientRequestFor(gateway)
    let cancelled = false
    let lastHydrate = -Infinity
    let current = new Set<string>()
    const inFlight = new Set<string>()
    const unsupported = new Set<string>()
    const incompatibleBatch = new WeakSet<Promise<boolean>>()
    // Rows that load after the connect get their first read on the next tick.
    const sentAt = new Map<string, number>()
    const backoff = new Map<string, { failures: number; until: number }>()
    const sessionTimers = new Map<string, number>()
    const dirty = new Set<string>()

    const ownerIdentity = (owner: SessionOwnerScope): { connectionId: null | string; profile: string } => {
      if (isSessionOwnerRoute(owner)) {
        return { connectionId: owner.connectionId, profile: owner.profile }
      }

      if (owner) {
        return { connectionId: primaryConnection, profile: String(owner) }
      }

      return { connectionId: primaryConnection, profile: activeGatewayProfileKey() }
    }

    const failed = (key: string, error: unknown) => {
      if (isMissingRpcMethod(error)) {
        unsupported.add(key)
      } else {
        const failures = (backoff.get(key)?.failures ?? 0) + 1
        backoff.set(key, { failures, until: Date.now() + Math.min(POLL_MS * 2 ** failures, MAX_BACKOFF_MS) })
      }

      if (!cancelled && current.has(key)) {
        setLiveWorkRosterSource(key, null)
      }
    }

    const publish = ([key, { covers }]: RosterRead, result: RosterResult, at: number) => {
      backoff.delete(key)

      // A source whose rows left the sidebar mid-read stays pruned.
      if (!cancelled && current.has(key)) {
        setLiveWorkRosterSource(key, Array.isArray(result?.sessions) ? result.sessions : [], at, covers)
      }
    }

    const readSource = async (read: RosterRead) => {
      const [key, { owner }] = read

      try {
        if (!cancelled && current.has(key)) {
          const at = Date.now()
          const result = await requestForSessionProfile<RosterResult>(owner, ambient, 'subagent.roster', {}, POLL_MS)
          publish(read, result, at)
        }
      } catch (error) {
        failed(key, error)
      } finally {
        inFlight.delete(key)
      }
    }

    const readSources = async (reads: RosterRead[]) => {
      const route = primaryRosterBatchRoute()
      const capability = route?.gateway.subagentRosterBatch

      if (!route || !capability || incompatibleBatch.has(capability)) {
        reads.forEach(read => void readSource(read))

        return
      }

      const candidates = reads.filter(read => {
        const { owner } = read[1]

        const eligible = owner === undefined ? gateway === route.gateway :
          route.mayShare(isSessionOwnerRoute(owner) ? owner.connectionId : null)

        if (!eligible) {
          void readSource(read)
        }

        return eligible
      })

      if (candidates.length < 2 || candidates.length > MAX_BATCH_PROFILES) {
        candidates.forEach(read => void readSource(read))

        return
      }

      let planExpired = false

      const selectors = await withTimeout(capability.then(supported => {
        if (!supported || cancelled || planExpired || route.gateway.subagentRosterBatch !== capability) {
          return []
        }

        return Promise.all(candidates.map(([, { owner }]) => {
          if (owner === undefined) {
            return { profile: null }
          }

          const [connectionId, profile] = isSessionOwnerRoute(owner)
            ? [owner.connectionId, owner.profile] as const : [null, String(owner)] as const

          return route.selector(connectionId, profile).catch(() => null)
        }))
      }), BATCH_PLAN_MS, 'Roster batch route not ready', () => { planExpired = true }).catch(() => [])

      const batch = candidates.flatMap((read, i) => {
        const selector = selectors[i]

        return selector && current.has(read[0]) ? [{ read, profile: selector.profile }] : []
      })

      const routeStillCurrent = () => route.isCurrent() && route.gateway.subagentRosterBatch === capability

      if (cancelled || batch.length < 2 || !routeStillCurrent()) {
        candidates.forEach(read => void readSource(read))

        return
      }

      const batched = new Set(batch.map(({ read }) => read))
      candidates.filter(read => !batched.has(read)).forEach(read => void readSource(read))
      const at = Date.now()
      let fallback = false

      try {
        const profiles = batch.map(({ profile }) => profile)
        const result = await route.gateway.request<RosterBatchResult>('subagent.roster', { profiles }, POLL_MS)

        if (!routeStillCurrent()) {
          return
        }

        const rows = result?.results

        if (!Array.isArray(rows) || rows.length !== batch.length) {
          fallback = true

          return
        }

        batch.forEach(({ read }, i) => {
          const item = rows[i]

          if (!Array.isArray(item?.sessions) || item.error) {
            failed(read[0], item?.error)
          } else {
            publish(read, item, at)
          }
        })
      } catch (error) {
        if (routeStillCurrent()) {
          batch.forEach(({ read: [key] }) => failed(key, error))
        }
      } finally {
        if (fallback) {
          incompatibleBatch.add(capability)
          batch.forEach(({ read }) => void readSource(read))
        } else {
          batch.forEach(({ read: [key] }) => inFlight.delete(key))
        }
      }
    }

    const refresh = (hydrate: boolean) => {
      if (cancelled) {
        return
      }

      const sources = rosterSources(gateway)
      syncRosterRoutes(sources)
      const roster = $liveWorkRoster.get()
      const now = Date.now()
      // Rows lit right now: a closed source covering one is re-read on the busy
      // cadence even when its last read was empty, so work an event feed saw
      // start after that read still gets its end confirmed.
      const lit = new Set([...$backgroundRunningSessionIds.get(), ...$delegatingSessionIds.get()])
      current = new Set(sources.keys())

      // Owners whose rows left the sidebar stop contributing.
      for (const key of Object.keys(roster)) {
        if (!current.has(key)) {
          setLiveWorkRosterSource(key, null)
        }
      }

      const onBattery = $onBattery.get()
      const idleCadenceMs = batteryPollInterval(ROSTER_IDLE_BACKSTOP_MS, onBattery)
      const coldBusyCadenceMs = batteryPollInterval(COLD_BUSY_MS, onBattery)
      const reads: RosterRead[] = []

      for (const [key, source] of sources) {
        const last = sentAt.get(key)
        const due = !inFlight.has(key) && !unsupported.has(key) && now >= (backoff.get(key)?.until ?? 0)
        const busy = rosterSourceHasWork(roster, key) || source.covers.some(sessionId => lit.has(sessionId))
        const retrying = backoff.has(key)
        const changeEvents = changeEventsAvailableForConnection(ownerIdentity(source.owner).connectionId)
        const openCadenceMs = busy || retrying || dirty.has(key) || !changeEvents ? POLL_MS : idleCadenceMs

        const warm =
          hydrate ||
          last === undefined ||
          (source.open ? now - last >= openCadenceMs : busy && now - last >= coldBusyCadenceMs)

        if (due && warm) {
          dirty.delete(key)
          sentAt.set(key, now)
          inFlight.add(key)
          reads.push([key, source])
        }
      }

      if (reads.length) {
        void readSources(reads)
      }
    }

    const probeSourceOnSessionChange = (tick: number) => {
      if (cancelled || !isWindowViewed()) {
        return
      }

      const notice = sessionsChangeNoticeForTick(tick)
      const sources = rosterSources(gateway)
      const roster = $liveWorkRoster.get()
      const lit = new Set([...$backgroundRunningSessionIds.get(), ...$delegatingSessionIds.get()])
      const now = Date.now()
      current = new Set(sources.keys())

      for (const [key, source] of sources) {
        if (!source.open || unsupported.has(key)) {
          continue
        }

        const id = ownerIdentity(source.owner)

        if (!changeEventsAvailableForConnection(id.connectionId)) {
          continue
        }

        const busy = rosterSourceHasWork(roster, key) || source.covers.some(sessionId => lit.has(sessionId))

        if (busy || now < (backoff.get(key)?.until ?? 0)) {
          continue
        }

        if (!sessionsNoticeMatchesOwner(notice, id.connectionId, id.profile)) {
          continue
        }

        if (inFlight.has(key)) {
          dirty.add(key)
          continue
        }

        if (sessionTimers.has(key)) {
          continue
        }

        const since = now - (sentAt.get(key) ?? -Infinity)
        const delay = Math.max(ROSTER_SESSIONS_CHANGE_COALESCE_MS, ROSTER_SESSIONS_CHANGE_MIN_GAP_MS - since)
        const handle = window.setTimeout(() => {
          sessionTimers.delete(key)

          if (
            cancelled ||
            $gateway.get() !== gateway ||
            !isWindowViewed() ||
            unsupported.has(key) ||
            Date.now() < (backoff.get(key)?.until ?? 0)
          ) {
            return
          }

          if (inFlight.has(key)) {
            dirty.add(key)

            return
          }

          const freshSources = rosterSources(gateway)
          current = new Set(freshSources.keys())
          const fresh = freshSources.get(key)

          if (fresh?.open) {
            dirty.delete(key)
            sentAt.set(key, Date.now())
            inFlight.add(key)
            void readSource([key, fresh])
          }
        }, delay)
        sessionTimers.set(key, handle)
      }
    }

    const hydrate = () => {
      if (Date.now() - lastHydrate >= FOCUS_MIN_GAP_MS) {
        lastHydrate = Date.now()
        refresh(true)
      }
    }

    const syncCurrentRoutes = () => {
      if (!cancelled) {
        syncRosterRoutes(rosterSources(gateway))
      }
    }

    const unsubscribers = [
      $sessions.listen(syncCurrentRoutes),
      $cronSessions.listen(syncCurrentRoutes),
      $messagingSessions.listen(syncCurrentRoutes),
      $unlistedSessionOwnerRows.listen(syncCurrentRoutes),
      $portalProjectSessions.listen(syncCurrentRoutes),
      $sessionOwnerHintsVersion.listen(syncCurrentRoutes),
      $sessionTiles.listen(syncCurrentRoutes),
      $sessionsChangeTick.listen(probeSourceOnSessionChange)
    ]

    let timer: null | number = null

    const stopTimer = () => {
      if (timer !== null) {
        window.clearInterval(timer)
        timer = null
      }
    }

    const startTimer = () => {
      if (timer === null) {
        timer = window.setInterval(() => {
          if (isWindowViewed()) {
            refresh(false)
          }
        }, POLL_MS)
      }
    }

    const syncViewed = () => {
      if (isWindowViewed()) {
        startTimer()
        hydrate()
      } else {
        stopTimer()

        for (const handle of sessionTimers.values()) {
          window.clearTimeout(handle)
        }

        sessionTimers.clear()
      }
    }

    hydrate()

    if (isWindowViewed()) {
      startTimer()
    }

    const onPowerResume = () => {
      if (cancelled) {
        return
      }

      lastHydrate = Date.now()
      backoff.clear()
      refresh(true)
    }

    window.addEventListener('focus', syncViewed)
    window.addEventListener('blur', syncViewed)
    document.addEventListener('visibilitychange', syncViewed)
    const unsubscribePower = window.hermesDesktop?.onPowerResume?.(onPowerResume)

    return () => {
      cancelled = true
      stopTimer()

      for (const handle of sessionTimers.values()) {
        window.clearTimeout(handle)
      }

      sessionTimers.clear()
      window.removeEventListener('focus', syncViewed)
      window.removeEventListener('blur', syncViewed)
      document.removeEventListener('visibilitychange', syncViewed)
      unsubscribePower?.()
      unsubscribers.forEach(unsubscribe => unsubscribe())
      $liveWorkRosterRoutes.set({})
    }
  }, [gateway, gatewayState, primaryConnection, primaryMode])
}

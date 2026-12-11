// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useSessionStateCache } from '@/app/session/hooks/use-session-state-cache'
import { getLatestSessionMessages, getSession, type SessionMessagesResponse } from '@/hermes'
import { toChatMessages } from '@/lib/chat-messages'
import { $changeEventsAvailable, notifySessionsChanged, resetLiveSync } from '@/store/live-sync'
import { $portalProjectSessions, setPortalProjectSessionsLoaded } from '@/store/portal-projects'
import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessions,
  _resetSessionOwnerHintsForTests,
  setCronSessions,
  setMessagingSessions,
  setSessionOwnerHint,
  setSessions
} from '@/store/session'
import { $sessionTiles, clearAllSessionStates } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { clearTranscriptTailPaging, transcriptTailState } from '@/store/transcript-tail'
import { makeSessionInfo } from '@/test/session-info'

import { useBackgroundSync } from './use-background-sync'

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal()),
  getLatestSessionMessages: vi.fn(),
  getProfiles: vi.fn(async () => ({ profiles: [] })),
  getSession: vi.fn()
}))
vi.mock('@/store/projects', async importOriginal => ({
  ...(await importOriginal()),
  refreshProjects: vi.fn(),
  refreshProjectTree: vi.fn()
}))

const noop = () => undefined
const requestGateway = vi.fn(async () => ({ sessions: [] })) as never
const scope = { connectionId: 'storage-owner', profile: 'work' }
const stateMessages = toChatMessages([{ content: 'cached', role: 'assistant', timestamp: 1 }])

function page(storedId: string): SessionMessagesResponse {
  return {
    messages: [{ content: 'remote reply', id: 42, role: 'assistant', timestamp: 2 }],
    pagination: { has_more: true, limit: 1, next_cursor: 'older', offset: 0, order: 'latest', returned: 1 },
    profile: scope.profile,
    session_id: storedId
  }
}

function renderSync(
  ids: string[],
  busyIds: string[] = [],
  activeIsMessaging = false,
  activeConnectionId = 'foreground'
) {
  let count = 1
  let published = 0
  const refreshSessions = vi.fn(async () => {
    // Publish asynchronously, like the real batched sidebar list request.
    await Promise.resolve()
    if (published === count) {
      return
    }
    published = count
    const rows = ids.map(id =>
      makeSessionInfo({
        connection_id: scope.connectionId,
        id,
        profile: scope.profile,
        message_count: count,
        last_active: count,
        _lineage_root_id: `root-${id}`
      })
    )
    setSessions(rows.filter(row => !['messaging', 'cron', 'portal'].includes(row.id)))
    const portalRows = rows
      .filter(row => row.id === 'portal')
      .map(row => ({ ...row, project_id: 'project', source: 'acp' }))
    if (portalRows.length) {
      setPortalProjectSessionsLoaded(scope, 'project', portalRows, ['portal'], portalRows.length)
    }
    setCronSessions(rows.filter(row => row.id === 'cron'))
    setMessagingSessions(rows.filter(row => row.id === 'messaging'))
  })
  const activeSessionId = 'rt-active'
  const busyRef = { current: false }
  const { result } = renderHook(() => {
    const cache = useSessionStateCache({
      activeSessionId,
      busyRef,
      selectedStoredSessionId: 'active',
      setAwaitingResponse: noop,
      setBusy: noop,
      setMessages: noop
    })
    useBackgroundSync({
      activeConnectionId,
      activeGatewayProfile: 'default',
      activeIsMessaging,
      activeSessionId,
      activeStoredSessionId: 'active',
      freshDraftReady: false,
      gatewayState: 'open',
      refreshActiveTranscript: noop,
      refreshCronJobs: noop,
      refreshCurrentModel: noop,
      refreshHermesConfig: noop,
      refreshMessagingSessions: noop,
      refreshSessions,
      requestGateway,
      updateSessionState: cache.updateSessionState,
      warmTranscriptCache: cache
    })
    return cache
  })
  return {
    refreshSessions,
    seed: () =>
      act(async () => {
        for (const id of ids.filter(id => id !== 'cold')) {
          result.current.updateSessionState(
            `rt-${id}`,
            state => ({
              ...state,
              busy: busyIds.includes(id),
              messages: stateMessages
            }),
            id
          )
        }
      }),
    changed: () => {
      count += 1
    },
    get: (id: string) => result.current.sessionStateByRuntimeIdRef.current.get(`rt-${id}`),
    evict: (id: string) => result.current.sessionStateByRuntimeIdRef.current.delete(`rt-${id}`)
  }
}

async function tick() {
  await act(async () => {
    notifySessionsChanged()
    await vi.advanceTimersByTimeAsync(10_000)
  })
}

describe('warm transcripts on background sync', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    resetLiveSync()
    $shellChoice.set(false)
    $changeEventsAvailable.set(true)
    $activeSessionId.set('rt-active')
    $selectedStoredSessionId.set('active')
    vi.mocked(getLatestSessionMessages).mockImplementation(async (id, owner, options) => {
      const latest = page(id)
      options?.tailCapture?.capture(id, latest, owner, owner)
      return latest
    })
  })

  afterEach(() => {
    cleanup()
    clearAllSessionStates()
    clearTranscriptTailPaging()
    _resetSessionOwnerHintsForTests({ storage: true })
    $portalProjectSessions.set({})
    setSessions([])
    setCronSessions([])
    setMessagingSessions([])
    $sessionTiles.set([])
    $changeEventsAvailable.set(false)
    $activeSessionId.set(null)
    $selectedStoredSessionId.set(null)
    vi.clearAllMocks()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('refreshes changed warm rows only, and stamps the exact resume scope', async () => {
    const cache = renderSync(['active', 'running', 'messaging', 'cron', 'cold'], ['running'])
    await cache.seed()
    await tick()
    expect(getLatestSessionMessages).not.toHaveBeenCalled()

    cache.changed()
    await tick()
    expect(vi.mocked(getLatestSessionMessages).mock.calls.map(([id]) => id)).toEqual(['messaging', 'cron'])
    expect(getLatestSessionMessages).toHaveBeenCalledWith(
      'messaging',
      scope,
      expect.objectContaining({ passive: true, tailCapture: expect.any(Object) })
    )
    expect(cache.get('messaging')).toMatchObject({
      messages: toChatMessages(page('messaging').messages),
      transcriptProvenance: {
        ...scope,
        coverage: 'latest-page',
        lineageRootId: 'root-messaging',
        source: 'persisted-display',
        storedSessionId: 'messaging'
      }
    })
    expect(transcriptTailState('messaging', scope)?.possiblyTruncated).toBe(true)
    expect(cache.get('running')?.messages).toBe(stateMessages)
    expect(cache.get('active')?.messages).toBe(stateMessages)
    expect(cache.get('cold')).toBeUndefined()

    await tick()
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
  })

  it.each(['visit', 'evict', 'owner change', 'lineage change', 'wrong profile', 'continuation'] as const)(
    'discards a completed read after %s during the request',
    async race => {
      const cache = renderSync(['warm'])
      await cache.seed()
      await tick()

      let release!: (value: SessionMessagesResponse) => void
      vi.mocked(getLatestSessionMessages).mockReturnValueOnce(
        new Promise(resolve => {
          release = resolve
        })
      )
      cache.changed()
      await tick()
      expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
      const before = cache.get('warm')
      const { tailCapture } = vi.mocked(getLatestSessionMessages).mock.calls[0][2] ?? {}

      await act(async () => {
        if (race === 'visit') {
          // The target is no longer selected by completion, but the read still loses ownership.
          $selectedStoredSessionId.set('warm')
          $selectedStoredSessionId.set('active')
        } else if (race === 'evict') {
          cache.evict('warm')
        } else if (race === 'owner change') {
          setSessionOwnerHint('warm', { ...scope, connectionId: 'different-owner' })
        } else if (race === 'lineage change') {
          setSessions($sessions.get().map(row => ({ ...row, _lineage_root_id: 'other-lineage' })))
        }
        const latest = page(race === 'continuation' ? 'continued' : 'warm')
        if (race === 'wrong profile') {
          latest.profile = 'other-profile'
        }
        tailCapture?.capture('warm', latest, scope, scope)
        release(latest)
      })
      expect(cache.get('warm')).toBe(race === 'evict' ? undefined : before)
      expect(transcriptTailState('warm', scope)).toBeUndefined()
    }
  )

  it('retries an empty page on a later full refresh even when the sidebar does not republish', async () => {
    const cache = renderSync(['warm'])
    await cache.seed()
    await tick()
    vi.mocked(getLatestSessionMessages).mockResolvedValueOnce({ ...page('warm'), messages: [] })
    cache.changed()
    await tick()
    expect(cache.get('warm')?.messages).toBe(stateMessages)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)

    await tick()
    expect(cache.get('warm')?.messages).toEqual(toChatMessages(page('warm').messages))
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
  })

  it('refreshes a warm Portal project chat from a scoped row delta without a full list read', async () => {
    $shellChoice.set(true)
    const cache = renderSync(['portal'], [], false, scope.connectionId)
    await cache.seed()
    await tick()
    cache.refreshSessions.mockClear()
    vi.mocked(getSession).mockResolvedValueOnce(
      makeSessionInfo({
        connection_id: scope.connectionId,
        id: 'portal',
        profile: scope.profile,
        _lineage_root_id: 'root-portal',
        last_active: 2,
        message_count: 2,
        project_id: 'project',
        source: 'acp'
      })
    )
    await act(async () => {
      notifySessionsChanged(
        { changes: [{ profile: scope.profile, seq: 1, session_ids: ['portal'], tree_changed: false }] },
        { connectionId: scope.connectionId, replayEpoch: 'portal' }
      )
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(getSession).toHaveBeenCalledWith('portal', scope)
    expect(cache.refreshSessions).not.toHaveBeenCalled()
    expect(cache.get('portal')?.messages).toEqual(toChatMessages(page('portal').messages))
  })

  it('catches up on window return even with a messaging session in the foreground', async () => {
    const cache = renderSync(['warm'], [], true)
    await cache.seed()
    await tick()
    cache.changed()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    await act(async () => window.dispatchEvent(new Event('focus')))
    expect(cache.get('warm')?.messages).toEqual(toChatMessages(page('warm').messages))
  })
})

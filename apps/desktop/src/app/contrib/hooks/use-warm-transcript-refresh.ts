import { type MutableRefObject, useLayoutEffect, useMemo } from 'react'

import { ambientOwnerConnectionId, sessionReadOwnerPin } from '@/api/client'
import { graftRefreshedTailOntoBackfill } from '@/app/chat/transcript-backfill'
import { transcriptRestScope } from '@/app/session/hooks/use-session-actions/provisional-transcript'
import { ambientResumeConnectionId } from '@/app/session/hooks/use-session-actions/resume-owner'
import {
  createPersistedDisplayTranscriptProvenance,
  hasPersistedDisplayTranscriptProvenance
} from '@/app/session/hooks/use-session-actions/transcript-provenance'
import { getLatestSessionMessages, type SessionInfo } from '@/hermes'
import { toChatMessages } from '@/lib/chat-messages'
import { sessionListFingerprint } from '@/lib/session-signatures'
import { $clarifyRequests } from '@/store/clarify'
import { $connectionRequests } from '@/store/connection-request'
import { gatewayActivationEpoch, pendingSessionReplay } from '@/store/gateway'
import { $changeEventsAvailable } from '@/store/live-sync'
import { $portalProjectSessions } from '@/store/portal-projects'
import { $projectTree, allProjectTreeSessions } from '@/store/project-tree'
import { hasBlockingPromptRequest } from '@/store/prompts'
import {
  $activeSessionId,
  $cronSessions,
  $messagingSessions,
  $selectedStoredSessionId,
  $sessions,
  sessionMatchesStoredId,
  sessionOwnerRouteFromRow
} from '@/store/session'
import { isSessionOwnerRoute } from '@/store/session-request-router'
import {
  $attentionSessionIds,
  $sessionStates,
  $sessionTiles,
  $workingSessionIds,
  knownOwnerForSession,
  runtimeSessionOwner
} from '@/store/session-states'
import { createTranscriptTailRefresh } from '@/store/transcript-tail'

import type { ClientSessionState } from '../../types'

import {
  preserveLocalTranscriptRows,
  refreshedTranscriptSignature,
  runtimeOwnsLiveTranscript
} from './transcript-reconcile'

export interface WarmTranscriptCache {
  runtimeIdByStoredSessionIdRef: MutableRefObject<Map<string, string>>
  sessionStateByRuntimeIdRef: MutableRefObject<Map<string, ClientSessionState>>
}

type UpdateSessionState = (
  runtimeId: string,
  update: (state: ClientSessionState) => ClientSessionState
) => ClientSessionState

function listedRows() {
  // Prefer the main source slices when they also hold a project row. Project
  // caches cover older chats past the Recents window in either layout.
  return [
    ...$sessions.get(),
    ...$cronSessions.get(),
    ...$messagingSessions.get(),
    ...Object.values($portalProjectSessions.get()).flatMap(entry => [
      ...(entry.sessions ?? []),
      ...(entry.shelfSessions ?? [])
    ]),
    ...allProjectTreeSessions()
  ]
}

function listedTarget(storedId: string, rows: readonly SessionInfo[]) {
  // Do not re-key an old runtime to a continuation here. Activate owns that
  // handoff, and a matching lineage alias alone is not a durable id match.
  const matches = rows.filter(row => row.id === storedId)
  const row = matches[0]
  const ambientConnectionId = ambientResumeConnectionId()
  const ambientOwner = ambientConnectionId || ambientOwnerConnectionId() || ''
  const connectionFor = (candidate: SessionInfo) => candidate.connection_id?.trim() || ambientOwner
  if (
    !row?.profile ||
    matches.some(other => connectionFor(other) !== connectionFor(row) || other.profile !== row.profile)
  ) {
    return undefined
  }

  // Use the same REST scope as switching from the sidebar, including an
  // explicit source for a tagged row or an untagged remote list.
  const scope = transcriptRestScope(sessionOwnerRouteFromRow(row), row, ambientConnectionId)
  const provenance = createPersistedDisplayTranscriptProvenance({
    storedSessionId: storedId,
    lineageRootId: row._lineage_root_id ?? null,
    scope
  })
  const connectionId = connectionFor(row)
  const ownerPin = sessionReadOwnerPin(storedId, scope)
  if (ownerPin.connectionId && ownerPin.connectionId !== connectionId) {
    // A conflicting remembered owner must not redirect an untagged list read.
    return undefined
  }
  return { row, scope, provenance, connectionId, fingerprint: sessionListFingerprint(row) }
}

function isSelected(row: SessionInfo, runtimeId: string): boolean {
  const selected = $selectedStoredSessionId.get()
  return $activeSessionId.get() === runtimeId || (selected !== null && sessionMatchesStoredId(row, selected))
}

function canRefresh(row: SessionInfo, runtimeId: string, state: ClientSessionState): boolean {
  const live = $sessionStates.get()[runtimeId]
  return (
    !isSelected(row, runtimeId) &&
    !$sessionTiles
      .get()
      .some(tile => tile.runtimeId === runtimeId || sessionMatchesStoredId(row, tile.storedSessionId)) &&
    !runtimeOwnsLiveTranscript(state, runtimeId) &&
    !runtimeOwnsLiveTranscript(live, runtimeId) &&
    !state.streamId &&
    !live?.streamId &&
    !$workingSessionIds.get().includes(row.id) &&
    !$attentionSessionIds.get().includes(row.id) &&
    !$clarifyRequests.get()[runtimeId] &&
    !$connectionRequests.get()[runtimeId] &&
    !hasBlockingPromptRequest(runtimeId) &&
    !pendingSessionReplay(runtimeId)
  )
}

function ownerMatches(runtimeId: string, target: NonNullable<ReturnType<typeof listedTarget>>): boolean {
  return [runtimeSessionOwner(runtimeId), knownOwnerForSession(runtimeId)].every(
    owner =>
      !isSessionOwnerRoute(owner) ||
      (owner.connectionId === target.connectionId &&
        (owner.targetProfile || owner.profile) === target.provenance.profile)
  )
}

function createWarmTranscriptReconciler(cache: WarmTranscriptCache, updateSessionState: UpdateSessionState) {
  const { runtimeIdByStoredSessionIdRef, sessionStateByRuntimeIdRef } = cache
  const observed = new Map<
    string,
    { runtimeId: string; connectionId: string; profile: string; lineageRootId: string | null; fingerprint: string }
  >()
  const signatures = new WeakMap<ClientSessionState['messages'], string>()
  let generation = 0
  let refreshVersion = 0
  let pending = false
  let draining = false

  const isBound = (storedId: string, runtimeId: string) =>
    runtimeIdByStoredSessionIdRef.current.get(storedId) === runtimeId

  const rememberRows = (rows = listedRows()) => {
    for (const [storedId, seen] of observed) {
      if (!isBound(storedId, seen.runtimeId) || !sessionStateByRuntimeIdRef.current.has(seen.runtimeId)) {
        observed.delete(storedId)
      }
    }
    for (const [runtimeId, state] of sessionStateByRuntimeIdRef.current) {
      const storedId = state.storedSessionId
      if (!storedId || !isBound(storedId, runtimeId) || observed.has(storedId)) {
        continue
      }
      const target = listedTarget(storedId, rows)
      if (target) {
        observed.set(storedId, {
          runtimeId,
          connectionId: target.connectionId,
          profile: target.provenance.profile,
          lineageRootId: target.provenance.lineageRootId,
          fingerprint: target.fingerprint
        })
      }
    }
  }

  async function reconcile(request: number) {
    const epoch = gatewayActivationEpoch()
    const isCurrentRound = () =>
      request === generation && $changeEventsAvailable.get() && epoch === gatewayActivationEpoch()
    const rows = listedRows()
    for (const [storedId, seen] of observed) {
      if (!isCurrentRound()) {
        return
      }
      const target = listedTarget(storedId, rows)
      if (
        !target ||
        target.connectionId !== seen.connectionId ||
        target.provenance.profile !== seen.profile ||
        target.provenance.lineageRootId !== seen.lineageRootId ||
        target.fingerprint === seen.fingerprint
      ) {
        continue
      }
      const { runtimeId } = seen
      const state = sessionStateByRuntimeIdRef.current.get(runtimeId)
      if (
        !state?.messages.length ||
        state.storedSessionId !== storedId ||
        !isBound(storedId, runtimeId) ||
        !canRefresh(target.row, runtimeId, state)
      ) {
        continue
      }
      if (!ownerMatches(runtimeId, target)) {
        continue
      }
      if (state.transcriptProvenance && !hasPersistedDisplayTranscriptProvenance(state, target.provenance)) {
        // Same stored id is not permission to merge across owners or lineages.
        continue
      }

      // A visit can start and finish during the REST read without leaving
      // the target active at completion. Revoke the write at selection time.
      let visited = false
      const noteVisit = () => {
        visited ||= isSelected(target.row, runtimeId)
      }
      const unlistenSelected = $selectedStoredSessionId.listen(noteVisit)
      const unlistenActive = $activeSessionId.listen(noteVisit)
      const ownsRead = () => {
        if (
          !isCurrentRound() ||
          visited ||
          !isBound(storedId, runtimeId) ||
          sessionStateByRuntimeIdRef.current.get(runtimeId) !== state ||
          !canRefresh(target.row, runtimeId, state) ||
          !ownerMatches(runtimeId, target)
        ) {
          return false
        }
        const current = listedTarget(storedId, listedRows())
        return (
          current?.connectionId === target.connectionId &&
          current.provenance.profile === target.provenance.profile &&
          current.provenance.lineageRootId === target.provenance.lineageRootId &&
          current.fingerprint === target.fingerprint
        )
      }

      const tailRefresh = createTranscriptTailRefresh()
      try {
        const page = await getLatestSessionMessages(storedId, target.scope, {
          passive: true,
          tailCapture: tailRefresh.sink
        }).catch(() => undefined)
        if (
          !page ||
          page.session_id !== storedId ||
          (page.profile && page.profile !== target.provenance.profile) ||
          !ownsRead()
        ) {
          // Keep the old fingerprint so the next list refresh can retry.
          continue
        }
        const signature = refreshedTranscriptSignature(page.messages, state, storedId)
        if (signature === undefined) {
          continue
        }
        if (signatures.get(state.messages) === signature) {
          tailRefresh.seedIfMissing()
        } else {
          const tail = toChatMessages(page.messages)
          const grafted = state.transcriptProvenance ? graftRefreshedTailOntoBackfill(tail, state.messages) : tail
          const next = updateSessionState(runtimeId, current => ({
            ...current,
            messages: preserveLocalTranscriptRows(grafted, current.messages),
            transcriptProvenance: target.provenance
          }))
          tailRefresh.commit(state.messages, grafted)
          signatures.set(next.messages, signature)
        }
        seen.fingerprint = target.fingerprint
      } finally {
        tailRefresh.cancel()
        unlistenSelected()
        unlistenActive()
      }
    }
  }

  // List publications can overlap; transcript reads never do. A concurrent
  // publish queues a pass, while ownsRead checks whether this specific row moved.
  async function refreshRows() {
    refreshVersion += 1
    pending = true
    if (draining) {
      return
    }
    draining = true
    try {
      while (pending) {
        pending = false
        await reconcile(generation)
      }
    } finally {
      draining = false
    }
  }

  return {
    rememberRows,
    listenToRows() {
      let previousRows = listedRows()
      let queued = false
      let stopped = false
      const onRowsChanged = () => {
        if (queued) {
          return
        }
        queued = true
        queueMicrotask(() => {
          if (stopped) {
            return
          }
          queued = false
          // A newly cached runtime may not have been observed yet. Compare
          // against the pre-publication row, not the just-refreshed baseline.
          rememberRows(previousRows)
          previousRows = listedRows()
          rememberRows(previousRows)
          void refreshRows()
        })
      }
      // Both full list reads and v1.0.1's targeted changes publish here.
      const unlisten = [$sessions, $cronSessions, $messagingSessions, $portalProjectSessions, $projectTree].map(store =>
        store.listen(onRowsChanged)
      )
      return () => {
        stopped = true
        generation += 1
        pending = false
        unlisten.forEach(dispose => dispose())
      }
    },
    async afterListRefresh(refresh: () => Promise<unknown> | unknown) {
      rememberRows()
      const request = generation
      const version = refreshVersion
      await refresh()
      // A no-change list read may not publish any rows. Retry an unaccepted
      // transcript on this pass without duplicating a scan the stores triggered.
      if (request === generation && version === refreshVersion) {
        await refreshRows()
      }
    },
    hasInactiveRows() {
      rememberRows()
      const rows = listedRows()
      return [...observed].some(([storedId, seen]) => {
        const target = listedTarget(storedId, rows)
        return target && !isSelected(target.row, seen.runtimeId)
      })
    }
  }
}

export function useWarmTranscriptRefresh({
  cache,
  enabled,
  activeSessionId,
  selectedStoredId,
  connectionId,
  profile,
  updateSessionState
}: {
  cache?: WarmTranscriptCache
  enabled: boolean
  activeSessionId: string | null
  selectedStoredId: string | null
  connectionId: string | null
  profile: string
  updateSessionState: UpdateSessionState
}) {
  const runtimeIdByStoredSessionIdRef = cache?.runtimeIdByStoredSessionIdRef
  const sessionStateByRuntimeIdRef = cache?.sessionStateByRuntimeIdRef
  const reconciler = useMemo(
    () =>
      runtimeIdByStoredSessionIdRef && sessionStateByRuntimeIdRef
        ? createWarmTranscriptReconciler(
            { runtimeIdByStoredSessionIdRef, sessionStateByRuntimeIdRef },
            updateSessionState
          )
        : undefined,
    [runtimeIdByStoredSessionIdRef, sessionStateByRuntimeIdRef, updateSessionState]
  )
  useLayoutEffect(
    () => (enabled ? reconciler?.listenToRows() : undefined),
    [connectionId, enabled, profile, reconciler]
  )
  useLayoutEffect(() => {
    if (enabled) {
      reconciler?.rememberRows()
    }
    // Remember the row while the cached runtime is still the active view, not
    // only after a list refresh has already observed a remote append.
  }, [activeSessionId, enabled, reconciler, selectedStoredId])
  return enabled ? reconciler : undefined
}

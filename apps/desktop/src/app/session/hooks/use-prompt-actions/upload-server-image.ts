import { hermesApi, uploadLocalFile } from '@/api/client'
import type { HermesStagedUpload } from '@/global'
import type { ComposerAttachment } from '@/store/composer'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection } from '@/store/session'

import { connectionAuthorityKey, type SubmissionDestination } from './submission-destination'
import { readFileDataUrlForAttach } from './utils'

interface HttpUploadRoute {
  connectionId?: string
  profile: null | string | undefined
}

/** Connection/profile of the destination session. Resolve before any read yields. */
function httpUploadRoute(destination: SubmissionDestination): HttpUploadRoute {
  const owner = destination.owner
  const route = typeof owner === 'object' && owner ? owner : null
  const rawConnectionId = route ? route.connectionId : destination.source.connectionId
  const mode = route?.mode ?? destination.connectionMode
  const connectionId = rawConnectionId || (mode === 'remote' ? undefined : 'local')

  const profile = route ? route.targetProfile || route.profile :
    (typeof owner === 'string' ? owner : undefined) || destination.source.profile || $activeGatewayProfile.get()

  assertUploadRoute(destination, connectionId)
  return { connectionId, profile }
}

/** Unnamed remote primaries cannot be pinned by registry id. Recheck after a native file read. */
function assertUploadRoute(destination: SubmissionDestination, connectionId: string | undefined) {
  if (connectionId === undefined && connectionAuthorityKey($connection.get()) !== destination.connectionAuthority) {
    throw new Error('Submission destination changed; retry from the original session')
  }
}

function postChatMedia(route: HttpUploadRoute, dataUrl: string, label: string, clip = false) {
  return hermesApi<{ path: string; mime_type: string }>({
    method: 'POST',
    path: clip ? '/api/chat/media-upload' : '/api/chat/image-upload',
    ...route,
    body: { data_url: dataUrl, filename: label }
  })
}

// Remote native Desktop sends attachment bytes over HTTP, never inside a
// gateway WebSocket frame: one huge frame queues every later RPC behind it,
// including the 5 s liveness ping, so a slow upload got the socket force-closed
// ("Hermes gateway connection closed"). The WS then only carries a small
// attach call naming the gateway-side copy (local change).

/** Put a local image on the gateway host; returns its gateway path for `image.attach`. */
export async function uploadRemoteImageOverHttp(
  destination: SubmissionDestination,
  path: string,
  label: string
): Promise<string> {
  const route = httpUploadRoute(destination)
  // Full-resolution file, not the chip preview (which may be a thumbnail).
  const reader = window.hermesDesktop?.readFileDataUrlForAttach ?? window.hermesDesktop?.readFileDataUrl
  const dataUrl = await reader?.(path)

  if (typeof dataUrl !== 'string' || !dataUrl) {
    throw new Error(`Could not read ${label}`)
  }

  assertUploadRoute(destination, route.connectionId)
  return (await postChatMedia(route, dataUrl, label)).path
}

/**
 * Stage a local file on the gateway host via the multipart upload route.
 * Electron main reads it by path (same checks as the attach read), so the
 * bytes never cross IPC as base64. Returns the staged-upload receipt for
 * `file.attach`, or only the gateway path when the backend issues none.
 */
export function stageRemoteFileOverHttp(
  destination: SubmissionDestination,
  path: string,
  label: string
): Promise<{ path: string; staged_upload?: HermesStagedUpload }> {
  return hermesApi<{ path: string; staged_upload?: HermesStagedUpload }>({
    method: 'POST',
    path: '/api/chat/file-upload',
    ...httpUploadRoute(destination),
    upload: { path, filename: label }
  })
}

/**
 * Upload an image attachment over HTTP for a server-owned composer queue.
 * Pin HTTP to the same owner before the native byte read yields. Images are
 * immutable admission payloads, never legacy agent.pending_images.
 */
export async function uploadServerOwnedImage(
  attachment: ComposerAttachment,
  destination: SubmissionDestination,
  path: string,
  label: string,
  sessionId: string,
  // Audio/video clips stage through /api/chat/media-upload (64 MiB), read by the attach reader.
  clip = false
): Promise<ComposerAttachment> {
  const route = httpUploadRoute(destination)

  const endpoint = clip ? '/api/chat/media-upload' : '/api/chat/image-upload'
  const inHand = !clip && attachment.previewUrl?.includes(';base64,') ? attachment.previewUrl : null

  // Main streams a file on this machine itself; only bytes already here, a browser tab's file and an
  // older shell take the data-URL path below.
  let result = inHand
    ? null
    : await uploadLocalFile<{ path: string; mime_type: string }>({
        ...route,
        filename: label,
        filePath: path,
        path: endpoint
      })

  if (!result) {
    const dataUrl =
      inHand ?? (clip ? await readFileDataUrlForAttach(path) : await window.hermesDesktop?.readFileDataUrl(path))

    if (typeof dataUrl !== 'string' || !dataUrl) {
      throw new Error(`Could not read ${label}`)
    }

    assertUploadRoute(destination, route.connectionId)
    result = await postChatMedia(route, dataUrl, label, clip)
  }

  return {
    ...attachment,
    path: result.path,
    mime: result.mime_type,
    attachedSessionId: sessionId,
    uploadState: undefined
  }
}

import type { BackendFetchOptions } from './api-transport'
import { joinBackendApiUrl } from './backend-api-url'
import { localFileJson, LocalFileUpload, sendLocalFile } from './local-file-upload'
import { requestWithOauthFallback } from './oauth-rest-request'
import {
  fetchAllProfilesAggregatePerProfile,
  fetchAllProfilesSessionsPerProfile,
  isAllProfilesAggregateRequest,
  isAllProfilesSessionListRequest
} from './profile-session-routing'

export interface BackendJsonDescriptor {
  authMode?: string
  baseUrl: string
  gatewayEndpoint?: unknown
  headers?: Record<string, string>
  token?: null | string
}

export interface BackendJsonTransportDeps {
  ensureNativeAccessToken: (baseUrl: string) => Promise<null | string>
  fetchJson: (
    url: string,
    token: null | string | undefined,
    opts: {
      bearer?: string
      body?: unknown
      freshSocket?: boolean
      gatewayDescriptor?: BackendJsonDescriptor
      headers?: Record<string, string>
      method?: string
      remoteBackend?: boolean
      timeoutMs?: number
      upload?: unknown
    }
  ) => Promise<unknown>
  fetchJsonViaOauthSession: (
    url: string,
    opts: {
      body?: unknown
      freshSocket?: boolean
      headers?: Record<string, string>
      method?: string
      timeoutMs?: number
      upload?: unknown
    }
  ) => Promise<unknown>
}

const FILE_READ_ROUTES = new Set(['/api/fs/read-text', '/api/fs/read-data-url', '/api/media/proxy'])
const FILE_UPLOAD_ROUTES = new Set(['/api/chat/image-upload', '/api/chat/media-upload', '/api/chat/file-upload'])

// Hermes Light: uploads and file reads have no size cap, so they get no deadline unless the caller set one
// (fetchJson / fetchJsonViaOauthSession treat an explicit 0 as unbounded).
function fileTransferTimeoutMs(path: string, opts: BackendFetchOptions): number | undefined {
  if (opts.timeoutMs !== undefined) {
    return opts.timeoutMs
  }

  const route = path.split('?', 1)[0]
  const method = (opts.method || 'GET').toUpperCase()

  const fileTransfer =
    Boolean(opts.upload) ||
    (method === 'POST' ? FILE_UPLOAD_ROUTES.has(route) : method === 'GET' && FILE_READ_ROUTES.has(route))

  return fileTransfer ? 0 : undefined
}

/** Recheck after alias translation and on every redial, using the exact descriptor about to receive the body. */
async function checkPausedRoute(path: string, read: (path: string) => Promise<unknown>) {
  const { pathname, searchParams } = new URL(path, 'http://hermes.local')
  const expected = searchParams.get('expected_profile')
  const install = searchParams.get('expected_install')
  const profile = searchParams.get('profile')?.trim().toLowerCase()

  if (!expected || !install || profile !== expected) {
    throw new Error('The routine no longer routes to the selected agent.')
  }

  const target = await read(`${pathname}?profile=${encodeURIComponent(profile)}`) as { install_id?: string; profile?: string }

  if (target?.install_id !== install || target.profile !== expected) {
    throw new Error('The routine no longer routes to the selected machine or agent.')
  }
}

/**
 * Shared REST transport for resolved backend descriptors. Attaches
 * `descriptor.headers` and (when present) `gatewayDescriptor` on every
 * native-gateway / token call, and carries `descriptor.headers` through both
 * bearer and cookie legs of OAuth fallback (#112072).
 */
export function createBackendJsonFetcher(deps: BackendJsonTransportDeps) {
  async function fetchJsonForBackend(descriptor: any, path: string, opts: BackendFetchOptions = {}): Promise<any> {
    const url = joinBackendApiUrl(descriptor.baseUrl, path)
    const timeoutMs = fileTransferTimeoutMs(path, opts)
    const file = opts.upload instanceof LocalFileUpload ? opts.upload : null
    // The dial that produced this descriptor may have followed a switch of the primary.
    file?.assertDestination()

    // A local file's encoding depends on the gateway it reaches; any other upload goes out as given.
    const withUpload = (send: (upload: unknown) => Promise<unknown>) =>
      file ? sendLocalFile(file, send) : send(opts.upload)

    if (opts.method === 'POST' && path.startsWith('/api/cron/jobs/paused/')) {
      await checkPausedRoute(path, probe => fetchJsonForBackend(descriptor, probe, { timeoutMs: opts.timeoutMs }))
    }

    // A native grant names one profile and the gateway refuses `all`: assemble the unified
    // session lists, project tree and PR scan from one read per profile, each carrying that
    // profile's own grant.
    if (descriptor.gatewayEndpoint && !opts.profileScoped) {
      const sessions = isAllProfilesSessionListRequest(opts.method, path)

      if (sessions || isAllProfilesAggregateRequest(opts.method, path)) {
        const listing = (await fetchJsonForBackend(descriptor, '/api/profiles', { timeoutMs: opts.timeoutMs })) as {
          profiles?: Array<{ name?: unknown }>
        }

        const profiles = (Array.isArray(listing?.profiles) ? listing.profiles : [])
          .map(profile => profile?.name)
          .filter((name): name is string => typeof name === 'string' && name.length > 0)

        const readProfile = (_profile: string, scoped: string) =>
          fetchJsonForBackend(descriptor, scoped, {
            body: opts.body,
            method: opts.method,
            profileScoped: true,
            timeoutMs: opts.timeoutMs
          })

        return sessions
          ? fetchAllProfilesSessionsPerProfile(path, profiles, readProfile)
          : fetchAllProfilesAggregatePerProfile(path, profiles, readProfile)
      }
    }

    if (descriptor.authMode === 'oauth') {
      const { body, freshSocket, method } = opts
      const options = { body, freshSocket, headers: descriptor.headers, method, timeoutMs }

      // A streamed image needs JSON on the cookie leg; byte uploads retain multipart.
      return requestWithOauthFallback(descriptor.baseUrl, {
        ensureNativeAccessToken: deps.ensureNativeAccessToken,
        requestWithBearer: (bearer: string) =>
          withUpload(upload =>
            deps.fetchJson(url, null, {
              ...options,
              bearer,
              remoteBackend: descriptor.mode === 'remote',
              upload
            })
          ),
        requestWithCookie: async () => {
          if (file) {
            return deps.fetchJsonViaOauthSession(url, { ...options, body: await localFileJson(file) })
          }

          return deps.fetchJsonViaOauthSession(url, { ...options, upload: opts.upload })
        }
      })
    }

    return withUpload(upload =>
      deps.fetchJson(url, descriptor.token, {
        body: opts.body,
        freshSocket: opts.freshSocket,
        gatewayDescriptor: descriptor.gatewayEndpoint ? descriptor : undefined,
        headers: descriptor.headers,
        method: opts.method,
        // An SSH backend is dialled through a loopback port forward; its descriptor marks it remote.
        remoteBackend: descriptor.mode === 'remote',
        timeoutMs,
        upload
      })
    )
  }

  return fetchJsonForBackend
}

// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { useComposerDrop } from '@/app/chat/composer/hooks/use-composer-drop'
import { ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from '@/app/chat/composer/scope'
import { useComposerActions } from '@/app/chat/hooks/use-composer-actions'
import { mainComposerScope } from '@/store/composer'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $connection } from '@/store/session'
import { clearWebappSession, seedWebappSession } from '@/test/webapp-session'

import { installBrowserDesktopBridge } from './browser-desktop-bridge'

afterEach(() => {
  cleanup()
  mainComposerScope.clear()
  clearNotifications()
  clearWebappSession()
  Reflect.deleteProperty(window, 'hermesDesktop')
  document.documentElement.removeAttribute('data-hermes-desktop-host')
  $connection.set(null)
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function png(size: number): Uint8Array {
  const bytes = new Uint8Array(size)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  return bytes
}

describe('browser upload routing', () => {
  async function onMini(onFirstUpload?: () => void) {
    seedWebappSession('served-token')
    vi.stubGlobal('fetch', async () => Response.json({ connections: [{ id: 'mini', kind: 'remote' }] }))
    expect(installBrowserDesktopBridge()).toBe(true)
    const desktop = window.hermesDesktop!
    await desktop.connections!.list()
    const local = await desktop.getConnection('default')
    $connection.set({ ...local, connectionId: 'mini', profile: 'research' })
    const uploads: URL[] = []
    vi.stubGlobal('fetch', async (url: URL) => {
      uploads.push(url)

      if (uploads.length === 1) {
        onFirstUpload?.()
      }

      return Response.json({ path: `/uploads/file-${uploads.length}` })
    })

    return { desktop, local, uploads }
  }

  it.each(['switch', 'switch back', 'refresh', 'other profile', 'other gateway'])('keeps pasted clips on one gateway on %s', async change => {
    const { local, uploads } = await onMini(() => {
      const mini = $connection.get()!

      if (change === 'refresh' || change.startsWith('other')) {
        $connection.set({ ...mini, isFullscreen: !mini.isFullscreen })

        return
      }

      $connection.set({ ...local, profile: mini.profile })

      if (change === 'switch back') {
        $connection.set(mini)
      }
    })
    const { result: actions } = renderHook(() =>
      useComposerActions({ activeSessionId: 'a', currentCwd: '', requestGateway: vi.fn() })
    )
    const attach = vi.fn(actions.current.attachDroppedItems)
    const owner = {
      ...MAIN_COMPOSER_SCOPE,
      connectionId: change === 'other gateway' ? 'local' : 'mini',
      profile: change === 'other profile' ? 'writing' : 'research'
    }
    const { result } = renderHook(() =>
      useComposerDrop({
        cwd: '',
        inputDisabled: false,
        insertInlineRefs: () => false,
        onAttachDroppedItems: attach,
        queueEntryId: undefined,
        recordUndoPoint: vi.fn(),
        requestMainFocus: vi.fn(),
        sessionKey: 'a'
      }),
      { wrapper: ({ children }) => createElement(ComposerScopeProvider, { value: owner }, children) }
    )
    const clips = ['one.mp4', 'two.mp4'].map(name => new File([name], name, { type: 'video/mp4' }))
    const clipboard = {
      getData: () => '',
      items: clips.map(file => ({ kind: 'file', getAsFile: () => file }))
    } as unknown as DataTransfer

    await act(async () => {
      expect(result.current.handleFilePaste(clipboard)).toBe(true)
      await attach.mock.results[0]?.value
    })

    const relay = '/api/relay/mini/api/chat/media-upload'
    const labels = mainComposerScope.$attachments.get().map(item => item.label)

    if (change.startsWith('other')) {
      expect(uploads).toEqual([])
      expect(labels).toEqual([])
      expect($notifications.get()).toContainEqual(expect.objectContaining({ kind: 'warning' }))

      return
    }

    expect.soft(uploads.map(url => url.pathname)).toEqual(change === 'refresh' ? [relay, relay] : [relay])
    expect(labels).toEqual(change === 'refresh' ? ['one.mp4', 'two.mp4'] : [])
  })

  it('keeps the gateway and profile from before image and clip encoding', async () => {
    const { desktop, local, uploads } = await onMini()
    const image = desktop.saveImageBuffer(png(8), '.png')
    const clip = desktop.stageFileForAttach!(new File(['clip'], 'clip.mp4', { type: 'video/mp4' }))
    $connection.set(local)
    await Promise.all([image, clip])

    expect(uploads.map(url => [url.pathname, url.searchParams.get('profile')]).sort()).toEqual([
      ['/api/relay/mini/api/chat/image-upload', 'research'],
      ['/api/relay/mini/api/chat/media-upload', 'research']
    ])
  })

  it.each([
    ['video/mp4', 'mp4'],
    ['video/x-m4v', 'm4v'],
    ['video/x-ms-wmv', 'wmv'],
    ['video/x-flv', 'flv']
  ])('stages a MIME-only %s clip and refuses oversized clips before upload', async (type, extension) => {
    const { desktop, uploads } = await onMini()
    const file = new File(['movie'], 'clipboard', { type })
    const path = await desktop.stageFileForAttach!(file)

    expect(desktop.getStagedFileDisplayName?.(path)).toBe(`clipboard.${extension}`)
    Object.defineProperty(file, 'size', { value: 64 * 1024 * 1024 + 1 })
    await expect(desktop.stageFileForAttach!(file)).rejects.toThrow('64 MiB')
    expect(uploads.map(url => url.pathname)).toEqual(['/api/relay/mini/api/chat/media-upload'])
  })

  it('stages files on the gateway and profile that opened the picker', async () => {
    const { desktop, local, uploads } = await onMini()
    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      $connection.set(local)
      Object.defineProperty(this, 'files', { value: [new File(['hello'], 'notes.txt')] })
      this.dispatchEvent(new Event('change'))
    })

    await desktop.selectPaths({})
    const url = uploads[0]!
    expect(url.pathname).toBe('/api/relay/mini/api/chat/file-upload')
    expect(url.searchParams.get('profile')).toBe('research')
  })
})

describe('browser image paste size', () => {
  it('stages an image over the old 16 MiB limit without a deadline', async () => {
    seedWebappSession('served-token')

    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ path: '/srv/hermes/cache/images/upload.png' }), { status: 200 }))

    vi.stubGlobal('fetch', fetchMock)
    expect(installBrowserDesktopBridge()).toBe(true)

    await expect(window.hermesDesktop!.saveImageBuffer(png(16 * 1024 * 1024 + 1), '.png')).resolves.toBe(
      '/srv/hermes/cache/images/upload.png'
    )
    expect((fetchMock.mock.calls[0] as [URL, RequestInit])[0].pathname).toBe('/api/chat/image-upload')
    expect((fetchMock.mock.calls[0] as [URL, RequestInit])[1].signal).toBeUndefined()
  })
})

describe('browser file stage size', () => {
  const overImageLimit = (name: string, type: string) =>
    new File([new Uint8Array(16 * 1024 * 1024 + 1)], name, { type })

  async function installBrowser() {
    seedWebappSession('served-token')

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), window.location.origin)

      if (url.pathname === '/api/chat/file-upload' && init?.method === 'POST') {
        return new Response(JSON.stringify({ path: '/srv/hermes/uploads/huge.zip' }), { status: 200 })
      }

      throw new Error(`Unexpected fetch: ${url}`)
    })

    vi.stubGlobal('fetch', fetchMock)
    expect(installBrowserDesktopBridge()).toBe(true)
    $connection.set(await window.hermesDesktop.getConnection('owner'))

    const uploads = () => fetchMock.mock.calls.filter(([input]) => String(input).includes('/api/chat/file-upload'))

    return { uploads }
  }

  const renderComposer = () =>
    renderHook(() => useComposerActions({ activeSessionId: null, currentCwd: '/workspace', requestGateway: vi.fn() }))

  it('uploads a picked non-image file over 16 MiB without an error', async () => {
    const { uploads } = await installBrowser()
    const { result } = renderComposer()
    const file = overImageLimit('huge.zip', 'application/zip')

    vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
      Object.defineProperty(this, 'files', { configurable: true, value: [file] })
      this.dispatchEvent(new Event('change'))
    })

    await act(async () => {
      await result.current.pickContextPaths('file')
    })

    const requests = uploads()
    expect(requests).toHaveLength(1)
    expect((requests[0]![1]!.body as FormData).get('file')).toMatchObject({ name: file.name, size: file.size })
    expect($notifications.get()).toHaveLength(0)
  })
})

import { EditorView } from '@codemirror/view'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { setApiRequestConnection, setApiRequestProfile } from '@/api/client'
import type { HermesApiRequest, HermesConnection } from '@/global'
import { BrowserApiError } from '@/lib/browser-transport'
import { noteHostFilesChanged } from '@/store/host-files'
import { $connection, setBusy } from '@/store/session'
import { notifyWorkspaceChanged } from '@/store/workspace-events'

import { LocalFilePreview } from './preview-file'
import { PreviewPane } from './preview-pane'

vi.mock('@/components/chat/shiki-highlighter', () => ({
  LazyShiki: ({ code }: { code: string }) => <pre>{code}</pre>
}))

vi.mock('./real-profile-consent-dialog', () => ({
  RealProfileConsentDialog: () => null
}))

// A remote gateway has no file watch on the host's disk: an open preview of a
// host file must pick up a rewrite under the same name.

const remote = { connectionId: 'gateway-a', mode: 'remote', profile: 'default' } as HermesConnection

let disk: Record<string, string>
let reads: string[]
let gate: null | Promise<void>
let readError: BrowserApiError | null

const textTarget = (path: string) => ({
  kind: 'file' as const,
  label: path.slice(path.lastIndexOf('/') + 1),
  path,
  previewKind: 'text' as const,
  source: path,
  url: `file://${path}`
})

const htmlDataUrl = (html: string) => `data:text/html;base64,${btoa(html)}`

beforeEach(() => {
  disk = {}
  reads = []
  gate = null
  readError = null
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
    window.setTimeout(() => callback(Date.now()), 0)
  )
  vi.stubGlobal('cancelAnimationFrame', (id: number) => window.clearTimeout(id))
  vi.stubGlobal('hermesDesktop', {
    api: async (request: HermesApiRequest) => {
      const url = new URL(request.path, 'http://gateway')
      const file = url.searchParams.get('path') ?? ''

      if (url.pathname === '/api/fs/git-root') {
        return { root: null }
      }

      reads.push(file)
      await gate
      if (readError) {
        throw readError
      }

      if (url.pathname === '/api/fs/read-text') {
        return { binary: false, path: file, text: disk[file], truncated: false }
      }

      if (url.pathname === '/api/fs/read-data-url') {
        return { dataUrl: htmlDataUrl(disk[file]) }
      }

      throw new Error(`Unexpected request: ${request.path}`)
    }
  })
  $connection.set(remote)
  setApiRequestConnection(remote.connectionId ?? null)
  setApiRequestProfile(remote.profile ?? null)
})

afterEach(() => {
  cleanup()
  setBusy(false)
  $connection.set(null)
  setApiRequestConnection(null)
  setApiRequestProfile(null)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('re-reads an open remote file after a real absence and once the agent settles, keeping it shown meanwhile', async () => {
  const path = '/workspace/note.txt'
  const hasFocus = vi.spyOn(window.document, 'hasFocus')

  const blurAndReturn = async (focusStaysInWindow: boolean) => {
    hasFocus.mockReturnValue(focusStaysInWindow)
    await act(async () => {
      window.dispatchEvent(new Event('blur'))
      await new Promise(resolve => window.setTimeout(resolve, 0))
    })
    hasFocus.mockReturnValue(true)
    await act(async () => {
      window.dispatchEvent(new Event('focus'))
    })
  }

  disk[path] = 'version A'
  render(<LocalFilePreview reloadKey={0} target={textTarget(path)} />)
  await screen.findByText('version A')

  // Focus moving into a widget's frame and back is not an absence.
  await blurAndReturn(true)
  expect(reads).toEqual([path])

  // Edited on the host while the window was away.
  let release!: () => void
  gate = new Promise(resolve => {
    release = resolve
  })
  disk[path] = 'version B'
  await blurAndReturn(false)

  expect(reads).toEqual([path, path])
  expect(screen.getByText('version A')).toBeTruthy()

  await act(async () => {
    release()
  })
  await screen.findByText('version B')
  gate = null

  // The agent rewrote it under the same name: read once, when its turn settles.
  disk[path] = 'version C'
  act(() => setBusy(true))
  await act(async () => {
    notifyWorkspaceChanged(path)
  })
  expect(reads).toEqual([path, path])

  await act(async () => {
    setBusy(false)
  })
  await screen.findByText('version C')
  expect(reads).toEqual([path, path, path])
})

it('re-reads under an open edit without touching the draft', async () => {
  const rangeDescriptors = Object.getOwnPropertyDescriptors(Range.prototype)
  const path = '/workspace/draft.txt'

  Object.defineProperties(Range.prototype, {
    getClientRects: { configurable: true, value: () => [] },
    getBoundingClientRect: { configurable: true, value: () => new DOMRect() }
  })

  try {
    disk[path] = 'baseline'
    const rendered = render(<LocalFilePreview reloadKey={0} target={textTarget(path)} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }))
    const editor = EditorView.findFromDOM(rendered.container.querySelector('.cm-content')!)!
    act(() => editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: 'my draft' } }))

    disk[path] = 'changed on the host'
    await act(async () => {
      noteHostFilesChanged()
    })

    expect(reads).toEqual([path, path])
    expect(EditorView.findFromDOM(rendered.container.querySelector('.cm-content')!)!.state.doc.toString()).toBe(
      'my draft'
    )
  } finally {
    Object.defineProperties(Range.prototype, rangeDescriptors)
  }
})

it('keeps the last read on transport or session errors and shows confirmed file removal', async () => {
  const path = '/workspace/note.txt'
  disk[path] = 'last available text'
  render(<LocalFilePreview reloadKey={0} target={textTarget(path)} />)
  await screen.findByText('last available text')

  for (const [status, detail] of [[503, 'SSH workspace is unavailable'], [404, 'Session not found']] as const) {
    readError = new BrowserApiError(status, JSON.stringify({ detail }))
    await act(async () => { noteHostFilesChanged() })
    expect(screen.getByText('last available text')).toBeTruthy()
  }

  readError = new BrowserApiError(404, JSON.stringify({ detail: 'File not found' }))
  await act(async () => { noteHostFilesChanged() })
  expect(screen.queryByText('last available text')).toBeNull()
  expect(screen.getByText(/file no longer exists/i)).toBeTruthy()
})

it('re-reads a remote HTML preview instead of re-rendering the bytes it opened with', async () => {
  const path = '/srv/report.html'

  const target = {
    dataUrl: htmlDataUrl('<h1>version A</h1>'),
    kind: 'file' as const,
    label: 'report.html',
    path,
    previewKind: 'html' as const,
    source: path,
    url: `file://${path}`
  }

  // Rewritten since the tab read it.
  disk[path] = '<h1>version B</h1>'

  let rendered!: ReturnType<typeof render>
  await act(async () => {
    rendered = render(<PreviewPane target={target} />)
  })
  const srcdoc = () => rendered.container.querySelector('iframe')?.getAttribute('srcdoc') ?? ''
  await waitFor(() => expect(srcdoc()).toContain('version B'))

  disk[path] = '<h1>version C</h1>'
  await act(async () => {
    noteHostFilesChanged()
  })
  await waitFor(() => expect(srcdoc()).toContain('version C'))
})

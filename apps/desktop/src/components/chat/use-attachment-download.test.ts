// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { setSessionOwnerResolver } from '@/api/client'
import { $connection } from '@/store/session'

import { useAttachmentDownload } from './use-attachment-download'

const previousDesktop = window.hermesDesktop

afterEach(() => {
  window.hermesDesktop = previousDesktop
  setSessionOwnerResolver(null)
  $connection.set(null)
})

it('restores only the owning attachment and opens or reveals the actual Save As destination', async () => {
  const target = '/work/report.pdf'
  const local = 'D:\\Downloads\\重命名.pdf'
  const openExternal = vi.fn()
  const revealPath = vi.fn(async () => true)
  let savedKey: string | undefined
  const saveGatewayFile = vi.fn(async ({ attachmentKey }: { attachmentKey?: string }) => {
    savedKey = attachmentKey
    return { saved: true, path: local }
  })
  window.hermesDesktop = {
    openExternal,
    revealPath,
    saveGatewayFile,
    savedAttachment: async (key: string) => (key === savedKey ? { path: local, canOpen: true } : null)
  } as never
  $connection.set({ connectionId: 'primary', mode: 'remote', profile: 'default' } as never)
  setSessionOwnerResolver(() => ({ connectionId: 'second', profile: 'coder' }))
  const card = renderHook(() => useAttachmentDownload(target, 'session'))
  await act(async () => {
    await card.result.current.download()
  })
  expect(saveGatewayFile.mock.calls[0][0]).toMatchObject({ connectionId: 'second', profile: 'coder', path: target })
  expect(card.result.current.saved).toBe(true)
  expect(openExternal).not.toHaveBeenCalled()
  card.unmount()
  const restored = renderHook(({ id }) => useAttachmentDownload(target, id), { initialProps: { id: 'session' } })
  await waitFor(() => expect(restored.result.current.saved).toBe(true))
  await restored.result.current.open()
  await restored.result.current.reveal()
  expect(openExternal).toHaveBeenCalledWith(local)
  expect(revealPath).toHaveBeenCalledWith(local)
  expect(saveGatewayFile).toHaveBeenCalledTimes(1)
  restored.rerender({ id: 'another' })
  expect(restored.result.current.saved).toBe(false)
  restored.unmount()
})

import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { translateNow } from '@/i18n'
import { desktopFsCacheKey } from '@/lib/desktop-fs'
import { downloadGatewayMediaFile, gatewayFileOwner } from '@/lib/media'
import { notifyError } from '@/store/notifications'
import { $connection } from '@/store/session'

const downloads = new EventTarget()

export function useAttachmentDownload(target: string, sessionId: string) {
  const connection = useStore($connection)
  const bridge = window.hermesDesktop
  const owner = gatewayFileOwner({ sessionId })
  // Pin both the download and its record to the card's owner, not the focused chat.
  const key =
    bridge?.savedAttachment && sessionId && connection
      ? JSON.stringify([
          owner.connectionId || desktopFsCacheKey({ ...connection, profile: owner.profile ?? undefined }),
          owner.profile || '',
          sessionId,
          target
        ])
      : undefined
  const [record, setRecord] = useState<{ key: string; canOpen: boolean } | null>(null)

  useEffect(() => {
    setRecord(null)
    if (!key || !bridge?.savedAttachment) {
      return
    }

    const lookup = bridge.savedAttachment
    let generation = 0
    const refresh = () => {
      const request = ++generation
      void lookup(key)
        .then(file => {
          if (generation === request) {
            setRecord(file ? { key, canOpen: file.canOpen } : null)
          }
        })
        .catch(error => {
          if (generation === request) {
            setRecord(null)
            console.warn('[file] Could not restore attachment download', error)
          }
        })
    }

    refresh()
    downloads.addEventListener('change', refresh)
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      downloads.removeEventListener('change', refresh)
      window.removeEventListener('focus', refresh)
    }
  }, [bridge, key])

  async function download() {
    const result = await downloadGatewayMediaFile(target, { owner, sessionId, attachmentKey: key })
    if (key && result.saved) {
      downloads.dispatchEvent(new Event('change'))
    }
    return result.saved
  }

  async function show(open: boolean) {
    if (!key || !bridge?.savedAttachment) {
      return
    }

    try {
      // Recheck on click: the user may have deleted or replaced the saved copy.
      const file = await bridge.savedAttachment(key, true)
      if (file && open && file.canOpen) {
        await bridge.openExternal(file.path)
      } else if (!file || !(await bridge.revealPath?.(file.path))) {
        downloads.dispatchEvent(new Event('change'))
        throw new Error(translateNow('fileMenu.revealMissing'))
      }
    } catch (error) {
      notifyError(error, translateNow('preview.unavailable'))
    }
  }

  const saved = record !== null && record.key === key
  return { saved, canOpen: saved && record.canOpen, download, open: () => show(true), reveal: () => show(false) }
}

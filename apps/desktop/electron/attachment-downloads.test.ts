import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { expect, test } from 'vitest'

import { attachmentDownloads } from './attachment-downloads'

test('a card restores the latest successful local copy, never a missing file or a different card’s overwrite', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-attachment-'))
  try {
    const load = () => attachmentDownloads(path.join(dir, 'index.json'), fs.writeFileSync)
    const original = path.join(dir, '结果 1.txt')
    const renamed = path.join(dir, 'local copy.txt')
    const script = path.join(dir, 'example.ps1')
    for (const file of [original, renamed, script]) {
      fs.writeFileSync(file, '')
    }
    const downloads = load()
    downloads.remember('card', { saved: true, path: original })
    downloads.remember('card', { saved: true, path: renamed })
    downloads.remember('card', { saved: false, canceled: true })
    const reopened = load()
    expect(reopened.lookup('card')).toEqual({ path: renamed, canOpen: true })
    reopened.remember('other', { saved: true, path: renamed })
    expect(reopened.lookup('card')).toBeNull()
    reopened.remember('script', { saved: true, path: script })
    expect(reopened.lookup('script')).toEqual({ path: script, canOpen: false })
    fs.unlinkSync(renamed)
    expect(reopened.lookup('other')).toBeNull()
    fs.writeFileSync(renamed, '')
    expect(load().lookup('other')).toBeNull()
  } finally {
    fs.rmSync(dir, { recursive: true })
  }
})

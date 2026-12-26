import fs from 'node:fs'
import path from 'node:path'

import { fileExists } from './fs-probes'
import type { GatewayFileSaveResult } from './gateway-file-download'
import { isNetworkShare } from './hardening'
import { isLaunchableLocalPath } from './local-filesystem-path'

/** Only a successful native Save As can associate a chat card with a local file. */
export function attachmentDownloads(index: string, write: (path: string, data: string) => void) {
  let files: Map<string, string> | undefined

  function records() {
    if (!files) {
      files = new Map(fileExists(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : [])
    }

    return files
  }

  function persist() {
    write(index, JSON.stringify([...records()]))
  }

  function remember(key: string, result: GatewayFileSaveResult) {
    if (!result.saved || !result.path) {
      return
    }

    const entries = records()
    // Saving a different attachment over this destination invalidates the old card.
    const identity = (file: string) => (process.platform === 'win32' ? file.toLowerCase() : file)
    const destination = identity(result.path)
    for (const [other, file] of entries) {
      if (identity(file) === destination) {
        entries.delete(other)
      }
    }
    entries.set(key, result.path)
    persist()
  }

  function lookup(key: string, explicit = false) {
    const file = records().get(key)
    if (!file || !path.isAbsolute(file)) {
      return null
    }

    // Restoring a transcript must not connect to a network share.
    if (!explicit && isNetworkShare(file)) {
      return {
        path: file,
        canOpen: !isLaunchableLocalPath(
          file,
          process.platform,
          () => null,
          () => null
        )
      }
    }

    if (!fileExists(file)) {
      records().delete(key)
      persist()
      return null
    }

    return { path: file, canOpen: !isLaunchableLocalPath(file) }
  }

  return { lookup, remember }
}

import { atom } from 'nanostores'

import { $busy } from './session'
import { $workspaceChangeTick } from './workspace-events'

/**
 * Ticks when files on the gateway host may have changed under a view that read
 * them once. This complements file watches (browser panes can poll a gateway
 * that supports `/api/fs/stat`; inline previews and older gateways do not).
 * Views showing a host file's contents re-read on this tick:
 * when the same file is opened again, when the agent changed files, and when
 * this window comes back from elsewhere (the file may have been edited on the
 * host meanwhile). Re-reads keep what is on screen until the new bytes land
 * and change nothing when the file did not change.
 *
 * A re-read can transfer the whole file, so this ticks per edge, not per step
 * of agent work.
 */
export const $hostFilesEpoch = atom(0)

export function noteHostFilesChanged(): void {
  $hostFilesEpoch.set($hostFilesEpoch.get() + 1)
}

// A file-mutating tool finished. While the selected session is busy, wait for
// it to settle so previews aren't re-downloaded after each tool. If it is idle,
// a tool in another session can refresh the preview right away.
$workspaceChangeTick.listen(() => {
  if (!$busy.get()) {
    noteHostFilesChanged()
  }
})

// The settle is also the backstop for writes no tool announced.
let prevBusy = $busy.get()

$busy.listen(busy => {
  if (prevBusy && !busy) {
    noteHostFilesChanged()
  }

  prevBusy = busy
})

// Only a real absence counts: focus moving into an iframe or webview inside the
// window (an interactive widget) blurs it too, and must not re-download files.
let away = false

function onLeave() {
  // Focus has settled on its new owner by the next task.
  window.setTimeout(() => {
    if (!document.hasFocus()) {
      away = true
    }
  }, 0)
}

function onReturn() {
  if (document.visibilityState === 'hidden') {
    away = true

    return
  }

  // Restoring a minimized window fires both events; the first one counts.
  if (away) {
    away = false
    noteHostFilesChanged()
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('blur', onLeave)
  window.addEventListener('focus', onReturn)
  document.addEventListener('visibilitychange', onReturn)
}

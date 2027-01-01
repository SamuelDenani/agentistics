/**
 * prompt-guard.ts — PURE: may a line be typed into this session's screen, and when a write did not
 * land, WHAT is the honest reason?
 *
 * `promptSession` (the one send path behind the composer, `agentop session prompt`, the broadcast and
 * `agentistics_session_message`) used to carry these decisions inline, harness by harness, and only
 * Codex got a post-failure diagnosis — every other harness answered "did not take the keystroke" with
 * the `ended` recovery attached to a session that was alive. They live here so each harness is tested
 * against its own screens, not argued from the shape of the code.
 *
 * Three reasons and no more, and they are not interchangeable:
 *  - `prompt`      a dialog is open: nothing was typed, answer it first.
 *  - `ended`       the pane is gone: reopen is the recovery.
 *  - `unconfirmed` the pane is alive and not on a dialog, and the submit could not be shown to have
 *                  landed: the message MAY have arrived, so the sender looks before it resends.
 * `ended` is never said of a live pane.
 */

import { dialogOnScreen } from './attention'
import type { HarnessId } from '@agentistics/core'
import { rulesFor } from './attention-rules'
import { classifyCodexSendFailure, codexIsBlockingFrame } from './codex-send'
import { claudeInputBox } from './initial-prompt'
import { inputFocusOf } from './input-focus'

export type SendFailure = 'prompt' | 'ended' | 'unconfirmed'

/**
 * gemini's "Usage limit reached … 1. Keep trying / 2. Stop" box (captured live 2026-10-09, gemini
 * 0.5x, `fixtures/gemini-quota/limit.txt`) has no `Enter to select` footer, so the attention rules
 * never see it — yet it swallows typed text, which is how a send read "typed, not sent".
 */
const GEMINI_QUOTA_DIALOG = /Usage limit reached[\s\S]*1\. Keep trying[\s\S]*2\. Stop/

/** Is this screen a dialog a typed line would answer instead of being a message? */
export function promptIsBlocked(harness: HarnessId, frame: readonly string[]): boolean {
  if (harness === 'codex') return codexIsBlockingFrame(frame)
  const text = frame.join('\n')
  if (harness === 'gemini' && GEMINI_QUOTA_DIALOG.test(text)) return true
  const rules = rulesFor(harness)
  return rules ? dialogOnScreen(rules, frame) : false
}

/** Why a write that the backend reported as not delivered did not land, read from the screen AFTER it. */
export function classifySendFailure(harness: HarnessId, frame: readonly string[], alive: boolean): SendFailure {
  if (harness === 'codex') return classifyCodexSendFailure(frame, alive)
  if (!alive) return 'ended'
  return promptIsBlocked(harness, frame) ? 'prompt' : 'unconfirmed'
}

/** How long a send waits for a booting pane to draw its input box. Under the session-message deadline (25 s). */
export const SURFACE_WAIT_MS = 15_000
const SURFACE_POLL_MS = 400
/** A pane that was not ready has to stay ready this many reads: a dialog can be the next thing drawn. */
const SURFACE_STREAK = 3

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/**
 * Wait until a typed line would be a message: the input box is on screen and no dialog is.
 * A booting pane buffers the keys and the dialog it draws next reads them — the folder-trust Enter
 * takes "No, exit" and the session dies with the message.
 *
 * shortcut: only claude waits; capture the other harnesses' boot screens before gating them.
 */
export async function awaitTypablePane(
  harness: HarnessId,
  capture: () => Promise<readonly string[]>,
  { timeoutMs = SURFACE_WAIT_MS, pollMs = SURFACE_POLL_MS } = {},
): Promise<{ state: 'ready' | 'dialog' | 'starting'; frame: readonly string[] }> {
  const deadline = Date.now() + timeoutMs
  let waited = false
  let streak = 0
  for (;;) {
    const frame = await capture()
    if (promptIsBlocked(harness, frame)) return { state: 'dialog', frame }
    if (harness !== 'claude') return { state: 'ready', frame }
    // A focus that left the box (agents list, detail view) is the send path's to bring back.
    if (claudeInputBox(frame) || inputFocusOf(frame) !== 'input') {
      if (!waited || ++streak >= SURFACE_STREAK) return { state: 'ready', frame }
    } else {
      waited = true
      streak = 0
    }
    if (Date.now() >= deadline) return { state: 'starting', frame }
    await sleep(pollMs)
  }
}

/** A session this young may still be deciding to exit, so its check waits `SETTLE_MS` first. */
const YOUNG_MS = 60_000
const SETTLE_MS = 1_500

/** `undefined` when the list could not be read: not knowing is never "it ended". */
export async function paneAlive(list: () => Promise<readonly { id: string; alive: boolean }[]>, id: string): Promise<boolean | undefined> {
  try {
    return (await list()).some(b => b.id === id && b.alive)
  } catch {
    return undefined
  }
}

/** A line that ends the session by itself: its pane closing is the command working, not a lost message. */
export function endsSession(harness: HarnessId, line: string): boolean {
  const typed = line.trim()
  return /^\/(exit|quit)$/.test(typed) || (harness === 'claude' && /^(exit|quit|:q!?|:wq!?)$/.test(typed))
}

/** Did the session end on the very keys just typed? */
export async function closedAfterSend(alive: () => Promise<boolean | undefined>, bornMs: number, settleMs = SETTLE_MS): Promise<boolean> {
  if (Date.now() - bornMs < YOUNG_MS) await sleep(settleMs)
  return (await alive()) === false
}

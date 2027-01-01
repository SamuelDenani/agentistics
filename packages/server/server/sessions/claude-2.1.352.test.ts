/**
 * Frames captured live from claude 2.1.352 under tmux, 2027-01-01. Its footers changed case and
 * order, every dialog read as idle, and a message sent to a new folder answered the trust dialog.
 */
import { describe, expect, test } from 'bun:test'
import { isFreeTextOption, markerReadOptions } from './approval-spec'
import { rulesFor } from './attention-rules'
import { dialogOnScreen } from './attention'
import { parseDialogOptions, readDialog } from './dialog-choice'
import { claudeInputBox, planPromptDelivery } from './initial-prompt'
import { awaitTypablePane } from './prompt-guard'

const RULE = '─'.repeat(100)
const TRUST = [
  RULE,
  ' Accessing workspace:',
  ' /tmp/new-folder',
  ' Files here can run code and change settings without asking. Security guide',
  ' ❯ No, continue without these permissions',
  '   Yes, I trust this folder',
  ' enter to confirm · esc to cancel',
]
const PERMISSION = [
  RULE,
  ' Bash command',
  ' Do you want to proceed?',
  ' ❯ 1. Yes',
  '   2. Yes, and don’t ask again for: curl *',
  '   3. No',
  ' tab to amend · ctrl+x r to report unwanted prompt · esc to cancel',
  `${'─'.repeat(80)} demo coordinator ─`,
]
const QUESTION = [
  RULE,
  '  Ask · Cor',
  '  ❯ 1. Vermelho',
  '    2. Azul',
  '    3. Type something else',
  '  ↑/↓ to navigate · enter to select · esc to cancel',
]
const INPUT = [`${'─'.repeat(80)} demo coordinator ─`, '❯ ', RULE, '  -- INSERT -- ⏵⏵ auto mode on (shift+tab to cycle)']

describe('claude 2.1.352', () => {
  const rules = rulesFor('claude')!

  test.each([['trust', TRUST], ['permission', PERMISSION], ['question', QUESTION]])('the %s dialog is a dialog', (_, frame) => {
    expect(dialogOnScreen(rules, frame)).toBe(true)
  })

  test('its options are read, and the free-text one is known', () => {
    expect(readDialog(TRUST, markerReadOptions('claude')).options.map(o => o.label)).toEqual(['No, continue without these permissions', 'Yes, I trust this folder'])
    expect(parseDialogOptions(PERMISSION)).toHaveLength(3)
    expect(isFreeTextOption('claude', 'Type something else')).toBe(true)
  })

  test('only the input box is an input box', () => {
    expect(claudeInputBox(INPUT)).toBe(true)
    for (const frame of [TRUST, PERMISSION, QUESTION, []]) expect(claudeInputBox(frame)).toBe(false)
  })

  test('the older `>` glyph under a rule is an input box too, and a bare `>` line is not', () => {
    expect(claudeInputBox([RULE, '> '])).toBe(true)
    expect(claudeInputBox(['● said', '> '])).toBe(false)
  })

  test('a dialog whose footer is reworded again is still never typed into', async () => {
    const reworded = TRUST.map(l => l.replace('enter to confirm · esc to cancel', 'press return to continue'))
    expect((await awaitTypablePane('claude', async () => reworded, { timeoutMs: 10, pollMs: 1 })).state).toBe('starting')
    let readyStreak = 0
    for (let i = 0; i < 6; i++) {
      const step = planPromptDelivery({ frame: reworded, rules, mode: 'submit', readyStreak })
      expect(step.action).toBe('wait')
      readyStreak = step.readyStreak
    }
  })
})

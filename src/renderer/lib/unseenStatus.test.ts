import { describe, expect, it } from 'vitest'
import { effectiveLaneRow, isLaneRowUnseen, isNodeUnread, isUserTerminalInput } from './unseenStatus'

describe('isUserTerminalInput', () => {
  it('rejects empty payloads and automatic xterm protocol responses emitted on attach/reload', () => {
    expect(isUserTerminalInput('')).toBe(false)
    // Primary / secondary / tertiary device attributes (DA1, DA2, DA3)
    expect(isUserTerminalInput('\x1b[?1;2c')).toBe(false)
    expect(isUserTerminalInput('\x1b[?62;22c')).toBe(false)
    expect(isUserTerminalInput('\x1b[>0;276;0c')).toBe(false)
    expect(isUserTerminalInput('\x1b[=0c')).toBe(false)
    // Cursor position and device status reports (CPR / DSR)
    expect(isUserTerminalInput('\x1b[1;1R')).toBe(false)
    expect(isUserTerminalInput('\x1b[0n')).toBe(false)
    expect(isUserTerminalInput('\x1b[?6n')).toBe(false)
    // Mode reports (DECRPM) and XTWINOPS window reports
    expect(isUserTerminalInput('\x1b[?2004;2$y')).toBe(false)
    expect(isUserTerminalInput('\x1b[8;40;120t')).toBe(false)
    // Focus in / focus out notifications (?1004)
    expect(isUserTerminalInput('\x1b[I')).toBe(false)
    expect(isUserTerminalInput('\x1b[O')).toBe(false)
    // Kitty keyboard query response
    expect(isUserTerminalInput('\x1b[?0u')).toBe(false)
    // OSC color queries (BEL and ST terminated), DCS, APC
    expect(isUserTerminalInput('\x1b]10;rgb:ffff/ffff/ffff\x07')).toBe(false)
    expect(isUserTerminalInput('\x1b]11;rgb:0000/0000/0000\x1b\\')).toBe(false)
    expect(isUserTerminalInput('\x1bP>|xterm.js(5.5.0)\x1b\\')).toBe(false)
    expect(isUserTerminalInput('\x1b_Gi=1;OK\x1b\\')).toBe(false)
    // SGR and X10 mouse tracking packets
    expect(isUserTerminalInput('\x1b[<35;42;12M')).toBe(false)
    expect(isUserTerminalInput('\x1b[<0;10;20m')).toBe(false)
    expect(isUserTerminalInput('\x1b[M !#')).toBe(false)
    // Back-to-back protocol replies in a single chunk
    expect(isUserTerminalInput('\x1b[?1;2c\x1b[>0;276;0c\x1b[I')).toBe(false)
  })

  it('accepts genuine user keystrokes, navigation keys, control keys, and paste', () => {
    expect(isUserTerminalInput('a')).toBe(true)
    expect(isUserTerminalInput('yes\r')).toBe(true)
    expect(isUserTerminalInput('\r')).toBe(true)
    expect(isUserTerminalInput('\x03')).toBe(true) // Ctrl-C
    expect(isUserTerminalInput('\x1b')).toBe(true) // Lone Escape
    expect(isUserTerminalInput('\x1b[A')).toBe(true) // Up arrow
    expect(isUserTerminalInput('\x1b[B')).toBe(true) // Down arrow
    expect(isUserTerminalInput('\x1b[5~')).toBe(true) // Page Up
    expect(isUserTerminalInput('\x1b[200~hello world\x1b[201~')).toBe(true) // Bracketed paste
    // Protocol reply followed by real user typing still counts as user input
    expect(isUserTerminalInput('\x1b[Ia')).toBe(true)
  })
})

describe('unseen reconciliation', () => {
  it('clears unseen only when lastSeenAt is at or after turn_ended_at', () => {
    const turnIso = '2026-12-03T12:00:00Z'
    const turnMs = Date.parse(turnIso)
    const row = { node: 'n1', state: 'idle' as const, unseen: true, turn_ended_at: turnIso }

    expect(isLaneRowUnseen(row, undefined, turnIso)).toBe(true)
    expect(isLaneRowUnseen(row, turnMs - 1000, turnIso)).toBe(true)
    expect(isLaneRowUnseen(row, turnMs, turnIso)).toBe(false)
    expect(effectiveLaneRow(row, turnMs, turnIso)?.unseen).toBe(false)
    expect(isNodeUnread(undefined, row, turnIso, turnMs)).toBe(false)
    expect(isNodeUnread({ unread: true }, row, turnIso, turnMs)).toBe(true)
  })
})

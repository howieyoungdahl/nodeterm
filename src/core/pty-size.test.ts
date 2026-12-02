import { describe, it, expect } from 'vitest'
import { effectiveSize, negotiateSize } from './pty-size'
import { IPC } from '../shared/ipc'

describe('effectiveSize', () => {
  it('is the subscriber s own size when there is exactly one (single-user path)', () => {
    expect(effectiveSize([{ cols: 120, rows: 40 }])).toEqual({ cols: 120, rows: 40 })
  })

  it('takes the smallest cols and the smallest rows independently', () => {
    // The narrow client and the short client can be different people.
    expect(
      effectiveSize([
        { cols: 120, rows: 24 },
        { cols: 80, rows: 60 }
      ])
    ).toEqual({ cols: 80, rows: 24 })
  })

  it('floors at 1 (node-pty throws on 0) and ignores non-finite sizes', () => {
    expect(effectiveSize([{ cols: 0, rows: 0 }])).toEqual({ cols: 1, rows: 1 })
    expect(effectiveSize([{ cols: 80, rows: 24 }, { cols: NaN, rows: 10 }])).toEqual({
      cols: 80,
      rows: 10
    })
  })

  it('returns null for an empty subscriber set', () => {
    expect(effectiveSize([])).toBeNull()
  })

  it('floors to integers (node-pty resize() rejects fractional cols/rows)', () => {
    // xterm's fit addon can hand us a fractional measurement on a zoomed/HiDPI canvas.
    expect(effectiveSize([{ cols: 80.7, rows: 24.9 }])).toEqual({ cols: 80, rows: 24 })
    // Flooring must not undercut the >=1 clamp: 0.5 cols is still a 1-col pty, not 0.
    expect(effectiveSize([{ cols: 0.5, rows: 0.5 }])).toEqual({ cols: 1, rows: 1 })
  })
})

describe('negotiateSize', () => {
  const v = (cols: number, rows: number, kind: 'view' | 'card' | 'relay' = 'view') => ({
    size: { cols, rows },
    cardWindow: kind === 'card',
    relay: kind === 'relay'
  })

  it('is smallest-wins when no card window is open', () => {
    expect(negotiateSize([v(89, 23), v(186, 50)])).toEqual({ cols: 89, rows: 23 })
  })

  it('lets an open card window outrank a smaller canvas view', () => {
    expect(negotiateSize([v(89, 23), v(186, 50, 'card')])).toEqual({ cols: 186, rows: 50 })
  })

  it('still counts the relay sink, which mirrors a real terminal', () => {
    expect(negotiateSize([v(89, 23), v(100, 30, 'relay'), v(186, 50, 'card')])).toEqual({
      cols: 100,
      rows: 30
    })
  })

  it('is null with no votes', () => {
    expect(negotiateSize([])).toBeNull()
  })
})

describe('per-session channels', () => {
  it('exposes the authoritative-size and closed channels', () => {
    expect(IPC.ptySize('pty-1')).toBe('pty:size:pty-1')
    expect(IPC.ptyClosed('pty-1')).toBe('pty:closed:pty-1')
  })
})

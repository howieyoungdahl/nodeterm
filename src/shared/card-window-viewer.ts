/**
 * The kanban card window (`ModalTerminal`) attaches to a node's session as its own VIEW, named by a
 * per-mount viewerId. The prefix is the contract between that view and the core's size negotiation
 * (`pty-size.ts`): a card window is the session the user explicitly opened big, so while one is
 * open and looking, the shared pty runs at ITS grid rather than at a hidden or thumbnail canvas
 * node's grid on some other tab or device.
 */
export const CARD_WINDOW_VIEWER_PREFIX = 'modal-'

/** A fresh, per-mount viewerId for a node's card window. Uniqueness only has to hold within one
 *  connection — the core namespaces viewer ids per client. */
export function cardWindowViewerId(nodeId: string): string {
  return `${CARD_WINDOW_VIEWER_PREFIX}${nodeId}-${Math.random().toString(36).slice(2, 8)}`
}

export function isCardWindowViewer(viewerId: string | null | undefined): boolean {
  return typeof viewerId === 'string' && viewerId.startsWith(CARD_WINDOW_VIEWER_PREFIX)
}

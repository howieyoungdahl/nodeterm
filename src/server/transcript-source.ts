import { realpath } from 'node:fs/promises'
import { locateClaude, locateCodexInHome } from '../core/handoff/locate'
import { OperatorConversationError, readConversationSource } from '../core/operator-conversation'

const SESSION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const TURN_ID = /^[A-Za-z0-9._-]{1,200}$/
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

export interface TranscriptSourceRef {
  provider: 'claude' | 'codex'
  session: string
  turn: string
  at: string
}

export function transcriptSourceRef(url: URL): TranscriptSourceRef | null {
  if (url.pathname !== '/transcript-source' || [...url.searchParams.keys()].length !== 4) return null
  const { provider, session, turn, at } = Object.fromEntries(url.searchParams)
  if ((provider !== 'claude' && provider !== 'codex') || !SESSION_ID.test(session ?? '') ||
    !TURN_ID.test(turn ?? '') || !TIMESTAMP.test(at ?? '') || !Number.isFinite(Date.parse(at))) return null
  return { provider, session, turn, at }
}

export type TranscriptSourceReader = (ref: TranscriptSourceRef) => ReturnType<typeof readConversationSource>

export function createTranscriptSourceReader({ claudeAccounts, codexHomes, secrets }: {
  claudeAccounts: () => string[]
  codexHomes: () => string[]
  secrets: string[]
}): TranscriptSourceReader {
  let busy = false
  return async ({ provider, session, at, turn }) => {
    if (busy) throw new OperatorConversationError('source_busy', 429)
    busy = true
    try {
      const candidates = provider === 'claude'
        ? await Promise.all([undefined, ...claudeAccounts()].map(account => locateClaude(session, account)))
        : await Promise.all([...new Set(codexHomes())].map(home => locateCodexInHome(session, home)))
      const paths = await Promise.all(candidates.filter((p): p is string => Boolean(p)).map(p => realpath(p).catch(() => null)))
      const files = [...new Set(paths.filter((p): p is string => Boolean(p)))].filter(p =>
        candidates.includes(p))
      if (files.length !== 1) throw new OperatorConversationError(
        files.length ? 'ambiguous_session' : 'transcript_unavailable', files.length ? 409 : 404)
      return await readConversationSource(files[0], session, provider, { at, turn }, secrets)
    } finally { busy = false }
  }
}

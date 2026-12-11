import { expect, it } from 'vitest'
import { KNOWN_SESSION_EVENT_TYPES } from '@deepseek-ai/dsh-session'
import { restoreReleasedV4Artifact } from '@deepseek-ai/dsh-session-format-v3-to-v4'
import type { SessionFormatEvent } from '@deepseek-ai/dsh-session-format'
import { sessionFormatCatalog } from '../src/index.ts'

it('preserves imported history in V4 and requires a reader that knows it', () => {
  const header = { version: 4, id: 'imported-account-history', createdAt: 1, isSeeded: false, delegationDepth: 0 }
  const history: SessionFormatEvent = { type: 'request/imported-history', seq: 0, time: 1, data: {
    source: 'account-workbench', truncated: false, messages: [{ role: 'assistant', content: 'previous answer' }],
  } }
  const reader = sessionFormatCatalog.createRestore(sessionFormatCatalog.encodeCurrentHeader(header, 0),
    { recovery: 'strict', validation: 'current' })
  reader.decodeRow(sessionFormatCatalog.encodeCurrentEvent(history))
  const artifact = reader.finish()
  expect(artifact.events).toEqual([history])
  const previousVocabulary = new Set(KNOWN_SESSION_EVENT_TYPES)
  previousVocabulary.delete(history.type)
  expect(() => restoreReleasedV4Artifact(artifact, previousVocabulary)).toThrow(/unknown event type.*request\/imported-history/)
})

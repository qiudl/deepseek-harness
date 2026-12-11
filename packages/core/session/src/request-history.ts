import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import type { RequestMessage, TextBlock } from '@deepseek-ai/dsh-llm'

/**
 * Validate and project one durable import without attributing it to a model run.
 * @param data - payload supplied at the live or restored Session boundary.
 * @returns the frozen original roles and text in account history order.
 * @throws when the payload exceeds the portable history contract.
 */
export function projectImportedHistory(data: unknown): readonly RequestMessage[] {
  if (!data || typeof data !== 'object' || Object.keys(data).length !== 3 || !('source' in data) || data.source !== 'account-workbench' ||
      !('truncated' in data) || typeof data.truncated !== 'boolean' || !('messages' in data) ||
      !Array.isArray(data.messages) || data.messages.length > 32) throw new Error('invalid imported request history')
  const messages: readonly unknown[] = data.messages
  let bytes = 0
  return deepFreeze(messages.map((entry): RequestMessage => {
    if (!entry || typeof entry !== 'object' || Object.keys(entry).length !== 2 || !('role' in entry) ||
        (entry.role !== 'user' && entry.role !== 'assistant') || !('content' in entry) ||
        typeof entry.content !== 'string' || !entry.content.trim() || entry.content.includes('\0') ||
        Buffer.from(entry.content, 'utf8').toString('utf8') !== entry.content) throw new Error('invalid imported message')
    const length = Buffer.byteLength(entry.content, 'utf8')
    bytes += length
    if (length > 32_768 || bytes > 65_536) throw new Error('imported request history exceeds its byte limit')
    const content: TextBlock[] = [{ type: 'text', text: entry.content }]
    return entry.role === 'user' ? { role: 'user', content } : { role: 'assistant', content }
  }))
}

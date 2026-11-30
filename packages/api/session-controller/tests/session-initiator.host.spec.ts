/** Session-initiator projection folding: latches the first human sender. */
import { describe, expect, it } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { applySessionInitiator } from '../src/list.ts'

function userEvent(seq: number, source: Record<string, unknown>): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: 1000 + seq,
    surfaceOp: 'append',
    data: createUserMessage({
      content: [{ type: 'text', text: `msg-${seq}` }],
      source: source as never,
    }),
  }
}

describe('applySessionInitiator', () => {
  it('stays null until a human user/message carries a non-empty sender, then latches it', () => {
    let state: string | null = null
    // Non-user injected context with a sender is ignored.
    state = applySessionInitiator(state, userEvent(1, { kind: 'context', sender: 'system' }))
    expect(state).toBeNull()

    // Human message without sender keeps state null.
    state = applySessionInitiator(state, userEvent(2, { kind: 'user' }))
    expect(state).toBeNull()

    // First human message with sender latches the initiator.
    state = applySessionInitiator(state, userEvent(3, { kind: 'user', sender: 'liyang.112' }))
    expect(state).toBe('liyang.112')

    // Subsequent messages from other senders keep the original initiator.
    state = applySessionInitiator(state, userEvent(4, { kind: 'user', sender: 'alice' }))
    expect(state).toBe('liyang.112')
  })
})

/** Session-initiator and participants projections: skip inherited fork prefix and latch own human senders. */
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { applySessionInitiator, applySessionParticipants, type SessionInitiatorState, type SessionParticipantsState } from '../src/list.ts'
import { ForkActorsStore } from '../src/fork-actors.ts'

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
    let state: SessionInitiatorState = { sessionId: 's-root', inheritedEventCount: 0, own: null }
    // Non-user injected context with a sender is ignored.
    expect(applySessionInitiator(state, userEvent(1, { kind: 'context', sender: 'system' }))).toBe(state)

    // Human message without sender keeps state null.
    expect(applySessionInitiator(state, userEvent(2, { kind: 'user' }))).toBe(state)

    // First human message with sender latches the initiator.
    state = applySessionInitiator(state, userEvent(3, { kind: 'user', sender: 'liyang.112' }))
    expect(state.own).toBe('liyang.112')

    // Subsequent messages from other senders keep the original initiator.
    const latched = state
    state = applySessionInitiator(state, userEvent(4, { kind: 'user', sender: 'alice' }))
    expect(state).toBe(latched)
    expect(state.own).toBe('liyang.112')
  })

  it('ignores inherited source events before inheritedEventCount on forked sessions', () => {
    let state: SessionInitiatorState = { sessionId: 's-fork', inheritedEventCount: 10, own: null }
    expect(applySessionInitiator(state, userEvent(3, { kind: 'user', sender: 'liyang.112' }))).toBe(state)
    expect(state.own).toBeNull()

    state = applySessionInitiator(state, userEvent(10, { kind: 'user', sender: 'theyueli' }))
    expect(state.own).toBe('theyueli')
  })
})

describe('applySessionParticipants', () => {
  it('collects distinct post-fork human senders in first-seen order and preserves references on no-ops', () => {
    let state: SessionParticipantsState = { sessionId: 's-fork', inheritedEventCount: 4, participants: [] }
    // Inherited events, non-user context, and senderless human prompts leave state unchanged.
    expect(applySessionParticipants(state, userEvent(1, { kind: 'user', sender: 'liyang.112' }))).toBe(state)
    expect(applySessionParticipants(state, userEvent(4, { kind: 'context', sender: 'system' }))).toBe(state)
    expect(applySessionParticipants(state, userEvent(5, { kind: 'user' }))).toBe(state)
    expect(applySessionParticipants(state, userEvent(6, { kind: 'user', sender: '' }))).toBe(state)

    // First human sender is added.
    state = applySessionParticipants(state, userEvent(7, { kind: 'user', sender: 'zhangchen' }))
    expect(state.participants).toEqual(['zhangchen'])

    // A second participant is appended.
    state = applySessionParticipants(state, userEvent(8, { kind: 'user', sender: 'wangxindong' }))
    expect(state.participants).toEqual(['zhangchen', 'wangxindong'])

    // Repeated senders preserve the exact state reference.
    const beforeRepeat = state
    state = applySessionParticipants(state, userEvent(9, { kind: 'user', sender: 'wangxindong' }))
    expect(state).toBe(beforeRepeat)
  })
})

describe('ForkActorsStore', () => {
  it('remembers, forgets, and persists fork operators without storageDomain', async () => {
    const ctx = new Context()
    const store = new ForkActorsStore(ctx)
    await store.initialize()
    const id = SessionId('session-forked-1')
    store.remember(id, 'theyueli')
    expect(store.get(id)).toBe('theyueli')
    store.forget(id)
    expect(store.get(id)).toBeUndefined()
    await store.persist(id, 'theyueli')
    expect(store.get(id)).toBe('theyueli')
    await ctx.fiber.dispose()
  })
})

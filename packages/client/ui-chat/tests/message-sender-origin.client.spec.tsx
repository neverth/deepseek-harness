// @vitest-environment jsdom
/**
 * Message-sender origin label on `template=modellaunch`: shown above user and
 * steering bubbles when `source.sender` is present, hidden on ordinary pages.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { PropsRenderSlots } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ChatConversationViewNode, SteeringMessageNode } from '@deepseek-ai/dsh-client-ui-chat/client'
import type { ChatNodeViewProps, UserContentInput } from '../src/client/contract/slots.ts'
import { SteeringMessageNodeView } from '../src/client/chat/MessageItem.tsx'
import { MessageSenderOrigin, readMessageSender } from '../src/client/chat/MessageSenderOrigin.tsx'
import { zh } from '../src/client/locale.ts'
import { createUserContentFixture } from './user-content-component-fixture.tsx'
import { unusedImageLoader } from './reasoning-component-fixture.tsx'

afterEach(cleanup)

const t: ChatNodeViewProps['t'] = makeTranslate(zh, commonZh)

describe('MessageSenderOrigin', () => {
  it('extracts a non-empty sender string from durable message sources', () => {
    expect(readMessageSender({ kind: 'user', sender: 'liyang.112' })).toBe('liyang.112')
    expect(readMessageSender({ kind: 'user', sender: '' })).toBeNull()
    expect(readMessageSender({ kind: 'user' })).toBeNull()
    expect(readMessageSender(null)).toBeNull()
  })

  it('renders only on template=modellaunch pages', () => {
    const makeHook = (launch: WorkspaceLaunch) =>
      (<S,>(select: (v: WorkspaceLaunch) => S) => select(launch)) as Parameters<typeof MessageSenderOrigin>[0]['useLaunch']

    const plainProps = {
      matched: 'liyang.112',
      useLaunch: makeHook({ groupId: undefined, template: undefined }),
    } as Parameters<typeof MessageSenderOrigin>[0]
    const plain = render(<MessageSenderOrigin {...plainProps} />)
    expect(plain.container.firstChild).toBeNull()

    const templatedProps = {
      matched: 'liyang.112',
      useLaunch: makeHook({ groupId: 'custom:1', template: 'modellaunch' }),
    } as Parameters<typeof MessageSenderOrigin>[0]
    const templated = render(<MessageSenderOrigin {...templatedProps} />)
    expect(templated.container.querySelector('[data-message-sender]')?.textContent).toBe('liyang.112')
  })

  it('renders the steering origin chain above admitted steering bubbles', () => {
    const renderUserContent = createUserContentFixture()
    const source = { kind: 'user', sender: 'alice' }
    const data: SteeringMessageNode = {
      kind: 'steering',
      messageId: 'steer-1' as SteeringMessageNode['messageId'],
      seq: 9,
      time: 9_000,
      content: [{ type: 'text', text: 'follow up' }] as never,
      source,
    }
    const node = {
      key: 'fixture:steering:9',
      id: '9',
      kind: 'steering',
      target: 'chat',
      anchorSeq: 9,
      location: { kind: 'session' },
      visibility: 'visible',
      data,
    } as ChatConversationViewNode
    const renderSlotChain = vi.fn(() => <span data-message-sender="">alice</span>)
    const renderFactorySlot: ChatNodeViewProps['renderFactorySlot'] = (name, input) => {
      if (name !== 'conversation.chat.user.content') throw new Error(`Unexpected factory: ${name}`)
      return renderUserContent(input as UserContentInput, () => null, t)
    }
    const props = {
      node,
      t,
      loadImage: unusedImageLoader,
      renderFactorySlot,
      openFile: vi.fn(),
      renderSlotChain: renderSlotChain as PropsRenderSlots<'conversation.chat.steering.before'>['renderSlotChain'],
    } as never as Parameters<typeof SteeringMessageNodeView>[0]

    const view = render(<SteeringMessageNodeView {...props} />)
    expect(renderSlotChain).toHaveBeenCalledExactlyOnceWith(
      'conversation.chat.steering.before',
      { source, kind: 'steering' },
      { fallback: null },
    )
    expect(view.container.querySelector('[data-message-sender]')?.textContent).toBe('alice')
  })
})

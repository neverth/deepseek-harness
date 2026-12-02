// @vitest-environment jsdom
/**
 * Top-right operator identity control and mandatory setup modal for
 * `template=modellaunch`: invisible on ordinary pages, blocks with a
 * non-dismissible modal until an email prefix is set, and lets set users
 * switch identities from the header popover.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type { WorkspaceLaunch } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { zh } from '../src/client/locales.ts'
import {
  ActorIdentityControl,
  allowsCustomModelLaunchActor,
  type ActorIdentityControlProps,
} from '../src/client/skeleton/ActorIdentityControl.tsx'

afterEach(cleanup)

const t: ActorIdentityControlProps['t'] = makeTranslate(zh, commonZh)

function renderControl(launch: WorkspaceLaunch, actor: string | undefined, setActor = vi.fn()) {
  const props = {
    t,
    setActor,
    useLaunch: (<S,>(select: (v: WorkspaceLaunch) => S) => select(launch)) as ActorIdentityControlProps['useLaunch'],
    useActor: (<S,>(select: (v: string | undefined) => S) => select(actor)) as ActorIdentityControlProps['useActor'],
  } as ActorIdentityControlProps
  return { ...render(<ActorIdentityControl {...props} />), setActor }
}

describe('ActorIdentityControl', () => {
  it('renders nothing outside template=modellaunch', () => {
    const view = renderControl({ groupId: undefined, template: undefined }, undefined)
    expect(view.container.firstChild).toBeNull()
    expect(document.querySelector('[data-modellaunch-actor-modal]')).toBeNull()
  })

  it('opens a non-dismissible setup modal when identity is unset on template=modellaunch', () => {
    const { setActor } = renderControl({ groupId: undefined, template: 'modellaunch' }, undefined)
    const dialog = screen.getByRole('dialog', { name: '设置当前身份' })
    expect(dialog).toBeTruthy()

    // Pressing Escape or clicking the backdrop does not dismiss the mandatory modal.
    fireEvent.keyDown(document, { key: 'Escape' })
    const mask = dialog.previousElementSibling as HTMLElement | null
    if (mask !== null) fireEvent.click(mask)
    expect(screen.getByRole('dialog', { name: '设置当前身份' })).toBeTruthy()

    // Submitting blank input shows a required error and does not save.
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByRole('alert').textContent).toContain('邮箱前缀')
    expect(setActor).not.toHaveBeenCalled()

    // Invalid input is rejected inline.
    const input = screen.getByLabelText('邮箱前缀')
    fireEvent.change(input, { target: { value: 'bad user' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(screen.getByRole('alert').textContent).toContain('空格')
    expect(setActor).not.toHaveBeenCalled()

    // Valid input normalizes the email suffix and saves.
    fireEvent.change(input, { target: { value: 'liyang.112@bytedance.com' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(setActor).toHaveBeenCalledExactlyOnceWith('liyang.112')
  })

  it('shows the saved identity and opens an editable popover without a skip/clear option', () => {
    const { setActor } = renderControl({ groupId: 'custom:1', template: 'modellaunch' }, 'liyang.112')
    expect(document.querySelector('[data-modellaunch-actor-modal]')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: '当前身份：liyang.112' }))
    const input = screen.getByLabelText('邮箱前缀')
    fireEvent.change(input, { target: { value: 'alice' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(setActor).toHaveBeenCalledExactlyOnceWith('alice')
  })

  it('allows manual customization only on direct devbox/local URLs and locks MLT iframe / proxy hosts to read-only', () => {
    const top = {}
    const iframe = {}
    expect(allowsCustomModelLaunchActor({ self: top, top, location: { hostname: '10.37.242.122' } })).toBe(true)
    expect(allowsCustomModelLaunchActor({ self: top, top, location: { hostname: 'localhost' } })).toBe(true)
    expect(allowsCustomModelLaunchActor({ self: top, top, location: { hostname: 'aml-qa-tools.bytedance.net' } })).toBe(false)
    expect(allowsCustomModelLaunchActor({ self: iframe, top, location: { hostname: '10.37.242.122' } })).toBe(false)

    // Simulated iframe: renders a read-only badge with no editable button or input.
    const originalTop = Object.getOwnPropertyDescriptor(window, 'top')
    Object.defineProperty(window, 'top', { configurable: true, value: {} })
    try {
      renderControl({ groupId: 'custom:1', template: 'modellaunch' }, 'liyang.112')
      expect(document.querySelector('[data-modellaunch-actor-readonly]')?.textContent).toContain('liyang.112')
      expect(screen.queryByRole('button', { name: '当前身份：liyang.112' })).toBeNull()
    } finally {
      if (originalTop !== undefined) Object.defineProperty(window, 'top', originalTop)
    }
  })
})

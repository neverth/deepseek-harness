// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SELECTED_STAGE_IDS,
  MODEL_LAUNCH_AUTO_CONTROL_CLAUSE,
  MODEL_LAUNCH_NO_CONTROL_CLAUSE,
  MODEL_LAUNCH_PROMPT_PREFIX,
  ModelLaunchModal,
  buildModelLaunchPrompt,
  estimateModelLaunchDuration,
} from '../src/client/skeleton/ModelLaunchModal.tsx'

afterEach(() => {
  cleanup()
})

describe('buildModelLaunchPrompt', () => {
  it('defaults to no control comparison and omits stages when default 5 are all selected', () => {
    const prompt = buildModelLaunchPrompt({
      targetEp: '  msrv-20261208-abc  ',
      needReference: false,
      selectedStageIds: DEFAULT_SELECTED_STAGE_IDS,
    })
    expect(prompt).toBe([
      MODEL_LAUNCH_PROMPT_PREFIX,
      '被测ep 或者 msrv 信息：msrv-20261208-abc',
      MODEL_LAUNCH_NO_CONTROL_CLAUSE,
    ].join('\n\n'))
    expect(prompt).not.toContain('执行环节：')
  })

  it('auto-derives reference when needReference is true and reference input is blank', () => {
    const prompt = buildModelLaunchPrompt({
      targetEp: 'ep-new-001',
      needReference: true,
      reference: '   ',
      selectedStageIds: DEFAULT_SELECTED_STAGE_IDS,
    })
    expect(prompt).toBe([
      MODEL_LAUNCH_PROMPT_PREFIX,
      '被测ep 或者 msrv 信息：ep-new-001',
      MODEL_LAUNCH_AUTO_CONTROL_CLAUSE,
    ].join('\n\n'))
  })

  it('includes explicit reference and custom stages in order when provided', () => {
    const prompt = buildModelLaunchPrompt({
      targetEp: 'ep-new-001',
      needReference: true,
      reference: 'msrv-online-ref',
      selectedStageIds: ['api', 'engine-bench', 'stability'],
    })
    expect(prompt).toBe([
      MODEL_LAUNCH_PROMPT_PREFIX,
      '被测ep 或者 msrv 信息：ep-new-001',
      '执行环节：API测试、引擎性能基准diff、稳定性测试',
      '参照对比信息：msrv-online-ref（需要对比参照，请复用或创建对应对照组 debug 服务进行对比）',
    ].join('\n\n'))
  })

  it('estimates duration accurately based on needReference and long-soak-6h', () => {
    const base = estimateModelLaunchDuration({ needReference: false, selectedStageIds: DEFAULT_SELECTED_STAGE_IDS })
    expect(base).toContain('75-122 分钟')
    const withRef = estimateModelLaunchDuration({ needReference: true, selectedStageIds: DEFAULT_SELECTED_STAGE_IDS })
    expect(withRef).toContain('95-152 分钟')
    expect(withRef).toContain('+20-30 分钟')
    const withSoak = estimateModelLaunchDuration({
      needReference: false,
      selectedStageIds: [...DEFAULT_SELECTED_STAGE_IDS, 'long-soak-6h'],
    })
    expect(withSoak).toContain('长稳压测约 6 小时')
  })
})

describe('ModelLaunchModal', () => {
  it('places target -> stages -> reference toggle in order and toggles reference input dynamically', () => {
    const onConfirm = vi.fn()
    const onClose = vi.fn()
    render(<ModelLaunchModal open onClose={onClose} onConfirm={onConfirm} />)

    // 默认选中「不需要对比参照」，不渲染参照输入框
    expect(screen.getByRole('radio', { name: /不需要对比参照/ }).getAttribute('aria-checked')).toBe('true')
    expect(screen.queryByRole('textbox', { name: '参照服务信息' })).toBeNull()

    // 必填校验文案包含「被测ep 或者 msrv 信息」
    fireEvent.click(screen.getByRole('button', { name: '确定' }))
    expect(screen.getByRole('alert').textContent).toContain('被测ep 或者 msrv 信息')

    // 切换到「需要对比参照」后出现选填输入框，且预计耗时增加
    fireEvent.click(screen.getByRole('radio', { name: /^需要对比参照/ }))
    const refInput = screen.getByRole('textbox', { name: '参照服务信息' })
    expect(refInput).toBeTruthy()
    expect(screen.getByText(/预计耗时约 95-152 分钟/)).toBeTruthy()

    // 不填参照服务信息、填被测目标并点确定 → 生成自动推导参照服务文案
    const targetInput = screen.getAllByRole('textbox')[0]!
    fireEvent.change(targetInput, { target: { value: 'msrv-20261209-demo' } })
    fireEvent.click(screen.getByRole('button', { name: '确定' }))

    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(onConfirm).toHaveBeenCalledWith([
      MODEL_LAUNCH_PROMPT_PREFIX,
      '被测ep 或者 msrv 信息：msrv-20261209-demo',
      MODEL_LAUNCH_AUTO_CONTROL_CLAUSE,
    ].join('\n\n'))
  })
})

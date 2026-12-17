import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import clsx from 'clsx'
import { IconChevronDownOutlineRegular, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import css from './ModelLaunchModal.module.css'

export const MODEL_LAUNCH_PROMPT_PREFIX =
  '请按照 model-launch-test skill要求，开始推进模型上线测试流程，使用智能体团队协作模式推进，请自行执行完成，非阻塞问题不停止问用户，以下是相关信息：'

export const MODEL_LAUNCH_FILLED_TOAST = '提示词已填充，请继续自定义调整后点击提交。'

export const MODEL_LAUNCH_NO_CONTROL_CLAUSE =
  '参照对比：本次不需要对比参照（不创建对照组 debug 服务，跳过对照组性能压测；推理配置质检仍可只读对比线上同模型服务）'

export const MODEL_LAUNCH_AUTO_CONTROL_CLAUSE =
  '参照对比：需要对比参照，未指定具体服务，请自动推导线上参照服务并复用或创建对照组 debug 服务进行对比'

export interface StageOption {
  readonly id: string
  readonly label: string
  readonly disabled?: boolean
  readonly statusHint?: string
  readonly durationMin?: readonly [number, number]
  readonly parallelGroup?: 'shared' | 'exclusive'
}

export const MODEL_LAUNCH_STAGE_OPTIONS: readonly StageOption[] = [
  { id: 'api', label: 'API测试', statusHint: '约 20-35 分钟 · 并行', durationMin: [20, 35], parallelGroup: 'shared' },
  { id: 'engine-bench', label: '引擎性能基准diff', statusHint: '约 20-30 分钟', durationMin: [20, 30], parallelGroup: 'exclusive' },
  { id: 'e2e-perf', label: 'EP端到端性能diff', statusHint: '约 20-35 分钟', durationMin: [20, 35], parallelGroup: 'exclusive' },
  { id: 'stability', label: '稳定性测试', statusHint: '约 20-35 分钟 · 并行', durationMin: [20, 35], parallelGroup: 'shared' },
  { id: 'config', label: '推理配置质检', statusHint: '约 5-10 分钟 · 并行', durationMin: [5, 10], parallelGroup: 'shared' },
  { id: 'long-soak-6h', label: '长稳压测-6h', statusHint: '约 6 小时 · 按需', durationMin: [360, 380], parallelGroup: 'exclusive' },
  { id: 'platform', label: '平台交互', disabled: true, statusHint: '当前实现中' },
  { id: 'eval', label: '效果评测', disabled: true, statusHint: '当前实现中' },
]

/** 常规上线默认全选的 5 个环节（不含按需的 6h 长稳压测）。 */
export const DEFAULT_SELECTED_STAGE_IDS: readonly string[] = [
  'api',
  'engine-bench',
  'e2e-perf',
  'stability',
  'config',
]

function isDefaultStageSelection(selectedIds: ReadonlySet<string>): boolean {
  if (selectedIds.size !== DEFAULT_SELECTED_STAGE_IDS.length) return false
  return DEFAULT_SELECTED_STAGE_IDS.every(id => selectedIds.has(id))
}

/**
 * 按真实并行关系估算总耗时说明：
 * - API测试、稳定性测试、推理配置质检持共享锁/只读并行，取最大值；
 * - 引擎基准、EP端到端压测独占压测位串行累加；
 * - 勾选「需要对比参照」时，新建对照组 debug 服务通常多花约 20-30 分钟；
 * - 勾选长稳压测-6h 时单独标注 +6 小时。
 */
export function estimateModelLaunchDuration(input: {
  needReference: boolean
  selectedStageIds: readonly string[]
}): string {
  const rawSet = new Set(input.selectedStageIds)
  const effectiveIds = rawSet.size > 0 ? rawSet : new Set(DEFAULT_SELECTED_STAGE_IDS)
  const chosen = MODEL_LAUNCH_STAGE_OPTIONS.filter(opt => !opt.disabled && effectiveIds.has(opt.id))
  const hasLongSoak = effectiveIds.has('long-soak-6h')

  let sharedLo = 0
  let sharedHi = 0
  let serialLo = 0
  let serialHi = 0
  for (const opt of chosen) {
    if (opt.id === 'long-soak-6h' || opt.durationMin === undefined) continue
    const [lo, hi] = opt.durationMin
    if (opt.parallelGroup === 'shared') {
      sharedLo = Math.max(sharedLo, lo)
      sharedHi = Math.max(sharedHi, hi)
    } else {
      serialLo += lo
      serialHi += hi
    }
  }
  const baseLo = chosen.some(o => o.id !== 'long-soak-6h') ? 15 : 8
  const baseHi = chosen.some(o => o.id !== 'long-soak-6h') ? 22 : 12
  const refLo = input.needReference ? 20 : 0
  const refHi = input.needReference ? 30 : 0

  const totalLo = baseLo + sharedLo + serialLo + refLo
  const totalHi = baseHi + sharedHi + serialHi + refHi

  const notes: string[] = []
  if (input.needReference) notes.push('含建对照组 debug 服务约 +20-30 分钟')
  if (hasLongSoak) notes.push('另含长稳压测约 6 小时')
  const suffix = notes.length > 0 ? `（${notes.join('；')}）` : '（API测试、稳定性测试、推理配置质检并行）'
  return `预计耗时约 ${totalLo}-${totalHi} 分钟${suffix}`
}

/**
 * 按表单填写内容组装模型上线测试提示词：
 * - 执行环节为常规默认全选（前 5 项）或未勾选时，不写入该字段，交由 skill 默认规则执行；
 * - 参照对比默认「不需要对比参照」；勾选「需要对比参照」时，填了具体服务则按指定服务对比，留空则自动推导。
 */
export function buildModelLaunchPrompt(input: {
  targetEp: string
  needReference?: boolean
  reference?: string
  selectedStageIds?: readonly string[]
}): string {
  const sections = [MODEL_LAUNCH_PROMPT_PREFIX]
  const target = input.targetEp.trim()
  if (target !== '') {
    sections.push(`被测ep 或者 msrv 信息：${target}`)
  }

  const enabledOptions = MODEL_LAUNCH_STAGE_OPTIONS.filter(opt => !opt.disabled)
  const rawSet = new Set(input.selectedStageIds ?? [])
  const activeIds = new Set(enabledOptions.filter(opt => rawSet.has(opt.id)).map(opt => opt.id))
  if (activeIds.size > 0 && !isDefaultStageSelection(activeIds)) {
    const stageLabels = enabledOptions.filter(opt => activeIds.has(opt.id)).map(opt => opt.label)
    sections.push(`执行环节：${stageLabels.join('、')}`)
  }

  if (input.needReference === true) {
    const ref = (input.reference ?? '').trim()
    if (ref !== '') {
      sections.push(`参照对比信息：${ref}（需要对比参照，请复用或创建对应对照组 debug 服务进行对比）`)
    } else {
      sections.push(MODEL_LAUNCH_AUTO_CONTROL_CLAUSE)
    }
  } else {
    sections.push(MODEL_LAUNCH_NO_CONTROL_CLAUSE)
  }

  return sections.join('\n\n')
}

export interface ModelLaunchModalProps {
  open: boolean
  onClose: () => void
  onConfirm: (prompt: string) => void
}

const ESTIMATED_MENU_HEIGHT = 310

/**
 * 首页「模型上线测试准出」结构化配置弹窗：采集被测 EP/MSRV、执行环节与参照对比配置并回填输入框。
 */
export function ModelLaunchModal({ open, onClose, onConfirm }: ModelLaunchModalProps) {
  const [targetEp, setTargetEp] = useState('')
  const [needReference, setNeedReference] = useState(false)
  const [reference, setReference] = useState('')
  const [selectedStageIds, setSelectedStageIds] = useState<string[]>([...DEFAULT_SELECTED_STAGE_IDS])
  const [dropdownOpen, setDropdownOpen] = useState(false)
  const [dropdownStyle, setDropdownStyle] = useState<CSSProperties>({})
  const [targetError, setTargetError] = useState('')
  const targetRef = useRef<HTMLTextAreaElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) {
      setDropdownOpen(false)
      setTargetError('')
      return
    }
    setTargetEp('')
    setNeedReference(false)
    setReference('')
    setSelectedStageIds([...DEFAULT_SELECTED_STAGE_IDS])
    setDropdownOpen(false)
    setTargetError('')
  }, [open])

  const updateDropdownPosition = useCallback(() => {
    const trigger = triggerRef.current
    if (trigger === null) return
    const rect = trigger.getBoundingClientRect()
    const spaceBelow = window.innerHeight - rect.bottom - 12
    const spaceAbove = rect.top - 12
    const openUpward = spaceBelow < ESTIMATED_MENU_HEIGHT && spaceAbove > spaceBelow
    if (openUpward) {
      setDropdownStyle({
        position: 'fixed',
        left: rect.left,
        width: rect.width,
        bottom: window.innerHeight - rect.top + 4,
        maxHeight: Math.max(160, Math.min(340, spaceAbove - 4)),
      })
    } else {
      setDropdownStyle({
        position: 'fixed',
        left: rect.left,
        width: rect.width,
        top: rect.bottom + 4,
        maxHeight: Math.max(160, Math.min(340, spaceBelow - 4)),
      })
    }
  }, [])

  useLayoutEffect(() => {
    if (!dropdownOpen) return
    updateDropdownPosition()
    window.addEventListener('resize', updateDropdownPosition)
    window.addEventListener('scroll', updateDropdownPosition, true)
    return () => {
      window.removeEventListener('resize', updateDropdownPosition)
      window.removeEventListener('scroll', updateDropdownPosition, true)
    }
  }, [dropdownOpen, updateDropdownPosition])

  useEffect(() => {
    if (!dropdownOpen) return
    const onPointerDown = (event: MouseEvent): void => {
      const target = event.target as Node
      if (triggerRef.current?.contains(target) || dropdownRef.current?.contains(target)) return
      setDropdownOpen(false)
    }
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        setDropdownOpen(false)
        triggerRef.current?.focus()
      }
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [dropdownOpen])

  const toggleStage = (id: string): void => {
    setSelectedStageIds(prev => (prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]))
  }

  const handleConfirm = (): void => {
    if (targetEp.trim() === '') {
      setTargetError('请填写被测ep 或者 msrv 信息')
      targetRef.current?.focus()
      return
    }
    const prompt = buildModelLaunchPrompt({ targetEp, needReference, reference, selectedStageIds })
    onConfirm(prompt)
  }

  const handleModalKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape' && dropdownOpen) {
      event.stopPropagation()
      event.preventDefault()
      setDropdownOpen(false)
    }
  }

  const selectedSet = new Set(selectedStageIds)
  const selectedLabels = MODEL_LAUNCH_STAGE_OPTIONS
    .filter(opt => !opt.disabled && selectedSet.has(opt.id))
    .map(opt => opt.label)
  const triggerText = selectedLabels.length === 0
    ? '未指定（按 skill 默认流程执行）'
    : isDefaultStageSelection(selectedSet)
      ? `默认全选（${selectedLabels.join('、')}）`
      : selectedLabels.join('、')
  const durationEstimate = estimateModelLaunchDuration({
    needReference,
    selectedStageIds,
  })

  const dropdownMenu = dropdownOpen && typeof document !== 'undefined'
    ? createPortal(
      <div
        ref={dropdownRef}
        data-menu-popup=""
        className={css.dropdown}
        style={dropdownStyle}
        role="listbox"
        aria-multiselectable="true"
        aria-label="执行环节"
      >
        {MODEL_LAUNCH_STAGE_OPTIONS.map((opt) => {
          const checked = !opt.disabled && selectedSet.has(opt.id)
          return (
            <button
              key={opt.id}
              type="button"
              role="option"
              aria-selected={checked}
              disabled={opt.disabled}
              className={clsx(css.option, opt.disabled && css.optionDisabled)}
              onClick={() => {
                if (!opt.disabled) toggleStage(opt.id)
              }}
            >
              <span className={css.optionLeft}>
                <span className={clsx(css.checkbox, checked && css.checkboxChecked)} aria-hidden="true">
                  {checked ? '✓' : ''}
                </span>
                <span>{opt.label}</span>
              </span>
              {opt.statusHint !== undefined && (
                <span className={css.optionStatus}>{opt.statusHint}</span>
              )}
            </button>
          )
        })}
      </div>,
      document.body,
    )
    : null

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title="模型上线测试准出"
        closeLabel="关闭弹窗"
        {...(css.modal === undefined ? {} : { className: css.modal })}
        onKeyDownCapture={handleModalKeyDownCapture}
        footer={(
          <div className={css.footer}>
            <button type="button" className={css.btnCancel} onClick={onClose}>
              取消
            </button>
            <button type="button" className={css.btnConfirm} onClick={handleConfirm}>
              确定
            </button>
          </div>
        )}
      >
        <p className={css.intro}>{MODEL_LAUNCH_PROMPT_PREFIX}</p>

        <div className={css.form}>
          <label className={css.field}>
            <span className={css.labelRow}>
              <span>被测ep 或者 msrv 信息</span>
              <span className={css.requiredMark} aria-hidden="true">*</span>
            </span>
            <textarea
              ref={targetRef}
              data-modal-autofocus=""
              className={clsx(css.textarea, targetError !== '' && css.textareaError)}
              value={targetEp}
              onChange={(event) => {
                setTargetEp(event.target.value)
                if (targetError !== '' && event.target.value.trim() !== '') setTargetError('')
              }}
              placeholder="请输入debug 服务 msrv、ep、链接等等任意能定位到被测资源的信息，如有特殊要求可直接口语化描述"
              aria-required="true"
              aria-invalid={targetError !== ''}
            />
            {targetError !== '' && <span className={css.errorText} role="alert">{targetError}</span>}
          </label>

          <div className={css.field}>
            <span className={css.labelRow}>
              <span>执行环节</span>
              <span className={css.optionalBadge}>选填</span>
            </span>
            <div className={css.selectWrap}>
              <button
                ref={triggerRef}
                type="button"
                className={css.selectTrigger}
                aria-haspopup="listbox"
                aria-expanded={dropdownOpen}
                onClick={() => { setDropdownOpen(prev => !prev) }}
              >
                <span className={clsx(css.selectValue, selectedLabels.length === 0 && css.selectPlaceholder)}>
                  {triggerText}
                </span>
                <span className={clsx(css.chevron, dropdownOpen && css.chevronOpen)} aria-hidden="true">
                  <IconChevronDownOutlineRegular size={14} />
                </span>
              </button>
            </div>
          </div>

          <div className={css.field}>
            <span className={css.labelRow}>
              <span>参照对比信息</span>
              <span className={css.optionalBadge}>选填 · 默认不对比</span>
            </span>
            <div className={css.radioGroup} role="radiogroup" aria-label="参照对比信息">
              <button
                type="button"
                role="radio"
                aria-checked={!needReference}
                className={clsx(css.radioCard, !needReference && css.radioCardActive)}
                onClick={() => { setNeedReference(false) }}
              >
                <span className={clsx(css.radioDot, !needReference && css.radioDotActive)} aria-hidden="true" />
                <span className={css.radioBody}>
                  <span className={css.radioTitle}>不需要对比参照</span>
                  <span className={css.radioSub}>默认跳过建对照组 debug 服务</span>
                </span>
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={needReference}
                className={clsx(css.radioCard, needReference && css.radioCardActive)}
                onClick={() => { setNeedReference(true) }}
              >
                <span className={clsx(css.radioDot, needReference && css.radioDotActive)} aria-hidden="true" />
                <span className={css.radioBody}>
                  <span className={css.radioTitle}>需要对比参照</span>
                  <span className={css.radioSub}>会复用/新建 debug 对照，约 +20-30 分钟</span>
                </span>
              </button>
            </div>
            {needReference && (
              <textarea
                className={css.textarea}
                value={reference}
                onChange={(event) => { setReference(event.target.value) }}
                placeholder="选填：请输入用于对比的已上线参照服务（msrv / ep），留空则自动推导参照服务"
                aria-label="参照服务信息"
              />
            )}
          </div>

          <div className={css.durationBox}>{durationEstimate}</div>
        </div>
      </Modal>
      {dropdownMenu}
    </>
  )
}

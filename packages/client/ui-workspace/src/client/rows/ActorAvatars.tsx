/**
 * 侧边栏共享飞书用户头像缓存与渲染组件（供「全量会话」与「模型上线测试」两个 Tab 共用）。
 *
 * - 同一页面内按批次合并查询 `api/personal/model-launch-view?actors=...`，避免每个行各自发请求；
 * - 渲染 16px 单头像与最多 3 个 + `+N` 叠放圆头像，悬停/点击 `+N` 弹出全部人员（头像 + 中文名 + 邮箱前缀）；
 * - 图片加载失败或未拉到头像时自动降级为首字母圆标。
 */
import { useEffect, useRef, useState } from 'react'
import clsx from 'clsx'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { ActorProfile, ModelLaunchViewPayload } from './model-launch-buckets.ts'
import css from './ModelLaunchGroupTree.module.css'

const PROFILE_ENDPOINT = 'api/personal/model-launch-view'
const BATCH_DEBOUNCE_MS = 60
const RETRY_DELAY_MS = 2_200

type Listener = () => void

const listeners = new Set<Listener>()
let profileStore: Readonly<Record<string, ActorProfile>> = {}
const requestedActors = new Set<string>()
const pendingBatch = new Set<string>()
let batchTimer: number | undefined
let retryTimer: number | undefined
let brokenStore = new Set<string>()

function notify(): void {
  for (const listener of listeners) listener()
}

/** 外部（如 `ModelLaunchGroupTree` 拉全量视图时）顺手灌入共享头像缓存，减少重复请求。 */
export function mergeActorProfiles(incoming: Readonly<Record<string, ActorProfile | undefined>>): void {
  let changed = false
  const next: Record<string, ActorProfile> = { ...profileStore }
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue
    const prev = next[key]
    if (prev?.name !== value.name || prev?.avatarUrl !== value.avatarUrl) {
      next[key] = value
      changed = true
    }
  }
  if (changed) {
    profileStore = next
    notify()
  }
}

async function flushActorBatch(isRetry: boolean): Promise<void> {
  const list = [...pendingBatch]
  pendingBatch.clear()
  if (list.length === 0) return
  if (typeof fetch !== 'function') return
  try {
    const response = await fetch(`${PROFILE_ENDPOINT}?actors=${encodeURIComponent(list.join(','))}`, {
      method: 'GET',
      cache: 'no-store',
    })
    if (!response.ok) return
    const data = await response.json() as Partial<ModelLaunchViewPayload>
    if (data.actors !== undefined) {
      mergeActorProfiles(data.actors)
    }
    if (!isRetry) {
      const missing = list.filter(a => profileStore[a]?.avatarUrl === undefined)
      if (missing.length > 0 && typeof window !== 'undefined') {
        window.clearTimeout(retryTimer)
        retryTimer = window.setTimeout(() => {
          for (const actor of missing) pendingBatch.add(actor)
          void flushActorBatch(true)
        }, RETRY_DELAY_MS)
      }
    }
  } catch {
    // 离线或单测环境无 Host 时静默降级为首字母圆标。
  }
}

function enqueueActors(actors: readonly string[]): void {
  let added = false
  for (const raw of actors) {
    const actor = raw.trim()
    if (actor === '' || requestedActors.has(actor)) continue
    requestedActors.add(actor)
    pendingBatch.add(actor)
    added = true
  }
  if (!added || typeof window === 'undefined') return
  window.clearTimeout(batchTimer)
  batchTimer = window.setTimeout(() => { void flushActorBatch(false) }, BATCH_DEBOUNCE_MS)
}

function markActorBroken(actor: string): void {
  if (brokenStore.has(actor)) return
  brokenStore = new Set(brokenStore)
  brokenStore.add(actor)
  notify()
}

/**
 * 订阅共享飞书用户资料缓存，并按批次自动预取缺失的 actor 头像与中文名。
 * @param actors - 当前组件展示的 actor 列表。
 * @returns 当前缓存的资料表与加载失败集合。
 */
export function useSharedActorProfiles(actors: readonly string[]): {
  readonly profiles: Readonly<Record<string, ActorProfile | undefined>>
  readonly brokenActors: ReadonlySet<string>
} {
  const [, setVersion] = useState(0)
  const key = actors.join(',')

  useEffect(() => {
    const listener = (): void => { setVersion(v => v + 1) }
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }, [])

  useEffect(() => {
    if (key !== '') enqueueActors(key.split(','))
  }, [key])

  return { profiles: profileStore, brokenActors: brokenStore }
}

/** 格式化头像悬停文案：`中文名 (邮箱前缀)`。 */
export function formatActorTooltip(actor: string, profile: ActorProfile | undefined): string {
  return profile?.name !== undefined && profile.name !== ''
    ? `${profile.name} (${actor})`
    : actor
}

/** 无头像时的首字母兜底字符。 */
export function actorInitial(actor: string, profile: ActorProfile | undefined): string {
  const label = profile?.name?.trim() || actor.trim()
  return label.length > 0 ? label[0]!.toUpperCase() : '?'
}

/** 单个飞书圆头像（附即时 Tooltip 与首字母降级）。 */
export function ActorAvatar({
  actor,
  profile,
  size,
  broken,
  onBroken,
}: {
  readonly actor: string
  readonly profile: ActorProfile | undefined
  readonly size: 'stack' | 'single' | 'sm'
  readonly broken: boolean
  readonly onBroken: (actor: string) => void
}) {
  const title = formatActorTooltip(actor, profile)
  if (!broken && profile?.avatarUrl !== undefined && profile.avatarUrl !== '') {
    const cls = size === 'stack'
      ? css.avatarImg
      : size === 'sm'
        ? clsx(css.avatarImg, css.avatarImgSm)
        : css.avatarSingle
    return (
      <Tooltip label={title} side="top" delayMs={120} portal>
        <img
          className={cls}
          src={profile.avatarUrl}
          alt={profile.name ?? actor}
          aria-label={title}
          loading="lazy"
          onError={() => { onBroken(actor) }}
        />
      </Tooltip>
    )
  }
  const fallbackCls = size === 'stack'
    ? clsx(css.avatarFallback, css.avatarFallbackStack)
    : size === 'sm'
      ? clsx(css.avatarFallback, css.avatarFallbackSm)
      : css.avatarFallback
  return (
    <Tooltip label={title} side="top" delayMs={120} portal>
      <span className={fallbackCls} aria-label={title}>
        {actorInitial(actor, profile)}
      </span>
    </Tooltip>
  )
}

/**
 * 最多展示 `maxVisible`（默认 3）个叠放飞书圆头像 + `+N` 浮层按钮（悬停/点击展示全部维护人）。
 */
export function AvatarStack({
  actors,
  profiles,
  brokenActors,
  onBroken,
  small = false,
  maxVisible = 3,
}: {
  readonly actors: readonly string[]
  readonly profiles: Readonly<Record<string, ActorProfile | undefined>>
  readonly brokenActors: ReadonlySet<string>
  readonly onBroken: (actor: string) => void
  readonly small?: boolean
  readonly maxVisible?: number
}) {
  const [popover, setPopover] = useState<{ readonly left: number; readonly top: number; readonly pinned: boolean } | null>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (popover === null) return
    const onDocPointerDown = (e: PointerEvent): void => {
      const target = e.target
      if (target instanceof Node
        && (triggerRef.current?.contains(target) || popoverRef.current?.contains(target))) {
        return
      }
      setPopover(null)
    }
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setPopover(null)
    }
    document.addEventListener('pointerdown', onDocPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
    }
  }, [popover])

  useEffect(() => () => { window.clearTimeout(closeTimerRef.current) }, [])

  if (actors.length === 0) return null
  const shown = actors.slice(0, maxVisible)
  const extra = actors.slice(maxVisible)
  const extraLabel = extra.map(a => formatActorTooltip(a, profiles[a])).join('、')

  const openPopover = (pinned: boolean): void => {
    window.clearTimeout(closeTimerRef.current)
    const el = triggerRef.current
    if (el === null) return
    const rect = el.getBoundingClientRect()
    const estimatedW = 200
    const rawLeft = rect.right - estimatedW
    const left = Math.max(8, Math.min(rawLeft, window.innerWidth - estimatedW - 8))
    const top = rect.bottom + 6
    setPopover(prev => ({ left, top, pinned: pinned || (prev?.pinned ?? false) }))
  }

  const scheduleClose = (): void => {
    window.clearTimeout(closeTimerRef.current)
    closeTimerRef.current = window.setTimeout(() => {
      setPopover(prev => (prev?.pinned ? prev : null))
    }, 160)
  }

  return (
    <span className={clsx(css.avatarStack, small && css.avatarStackInline)}>
      {extra.length > 0 && (
        <button
          ref={triggerRef}
          type="button"
          className={clsx(css.avatarMore, small && css.avatarMoreSm)}
          aria-label={extraLabel}
          aria-expanded={popover !== null}
          data-avatar-overflow=""
          onMouseEnter={() => { openPopover(false) }}
          onMouseLeave={scheduleClose}
          onClick={(e) => {
            e.stopPropagation()
            if (popover?.pinned) setPopover(null)
            else openPopover(true)
          }}
        >
          +{extra.length}
        </button>
      )}
      {[...shown].reverse().map(actor => (
        <ActorAvatar
          key={actor}
          actor={actor}
          profile={profiles[actor]}
          size={small ? 'sm' : 'stack'}
          broken={brokenActors.has(actor)}
          onBroken={onBroken}
        />
      ))}
      {popover !== null && (
        <div
          ref={popoverRef}
          className={css.avatarPopover}
          style={{ left: popover.left, top: popover.top }}
          role="dialog"
          data-avatar-popover=""
          onMouseEnter={() => { window.clearTimeout(closeTimerRef.current) }}
          onMouseLeave={scheduleClose}
          onClick={(e) => { e.stopPropagation() }}
        >
          {actors.map((actor) => {
            const profile = profiles[actor]
            const showImg = !brokenActors.has(actor) && profile?.avatarUrl !== undefined && profile.avatarUrl !== ''
            return (
              <div key={actor} className={css.avatarPopoverRow}>
                {showImg
                  ? (
                    <img
                      className={css.avatarPopoverImg}
                      src={profile.avatarUrl}
                      alt={profile.name ?? actor}
                      onError={() => { onBroken(actor) }}
                    />
                  )
                  : <span className={css.avatarPopoverFallback}>{actorInitial(actor, profile)}</span>}
                <div className={css.avatarPopoverText}>
                  <span className={css.avatarPopoverName}>{profile?.name ?? actor}</span>
                  {profile?.name !== undefined && profile.name !== '' && (
                    <span className={css.avatarPopoverActor}>{actor}</span>
                  )}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </span>
  )
}

/** 供「全量会话」分组行直接使用的单人飞书头像组件。 */
export function SharedCreatorAvatar({ actor }: { readonly actor: string }) {
  const { profiles, brokenActors } = useSharedActorProfiles([actor])
  return (
    <ActorAvatar
      actor={actor}
      profile={profiles[actor]}
      size="single"
      broken={brokenActors.has(actor)}
      onBroken={markActorBroken}
    />
  )
}

/** 供「全量会话」会话行直接使用的发起人+参与人叠放飞书头像组件。 */
export function SharedSessionAvatarStack({ actors }: { readonly actors: readonly string[] }) {
  const { profiles, brokenActors } = useSharedActorProfiles(actors)
  return (
    <AvatarStack
      actors={actors}
      profiles={profiles}
      brokenActors={brokenActors}
      onBroken={markActorBroken}
      small
      maxVisible={3}
    />
  )
}

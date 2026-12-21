// @vitest-environment jsdom
/**
 * 验证 `ModelLaunchGroupTree` 组件完整交互链路：
 * - 拉取 `/api/personal/model-launch-view` 并过滤无模型分组；
 * - 分组列表默认最多展示 3 个，但运行中的第 5 个分组保底露出；
 * - 展开分组后会话不展示用户 input preview，且右侧展示发起人与参与人的飞书圆头像；
 * - 点击编辑按钮弹出归属弹窗并提交 `POST api/personal/model-launch-view`。
 */
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { zh, type WorkspaceKey } from '../src/client/locales.ts'
import { ModelLaunchGroupTree } from '../src/client/rows/ModelLaunchGroupTree.tsx'
import type { CustomGroupMembership } from '../src/client/tree.ts'

function sid(id: string): SessionId {
  return brandString<SessionId>(id)
}

function makeSummary(
  id: string,
  title: string,
  updatedAt: number,
  options?: {
    readonly initiator?: string
    readonly participants?: readonly string[]
    readonly running?: boolean
    readonly preview?: string
  },
): SessionSummary {
  return {
    id: sid(id),
    title,
    updatedAt,
    createdAt: updatedAt - 1000,
    blank: false,
    running: options?.running ?? false,
    agentAvailable: true,
    formatStatus: 'current',
    retainedBy: {},
    ...(options?.preview === undefined ? {} : { latestPrompt: options.preview }),
    projectionValues: {
      ...(options?.initiator === undefined ? {} : { sessionInitiator: options.initiator }),
      ...(options?.participants === undefined ? {} : { sessionParticipants: [...options.participants] }),
    },
  } as SessionSummary
}

const t = (key: WorkspaceKey, params?: Record<string, string | number>): string => {
  let out: string = zh[key]
  if (params !== undefined) {
    for (const [k, v] of Object.entries(params)) {
      out = out.replaceAll(`{${k}}`, String(v))
    }
  }
  return out
}

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('ModelLaunchGroupTree component', () => {
  it('limits groups to 3 except running ones, hides input previews, renders participant avatars, and saves overrides', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body)) as { groupId: string; model: string; version: string; hardware: string }
        return new Response(JSON.stringify({
          groups: {
            [body.groupId]: { model: body.model, version: body.version, hardware: body.hardware, source: 'manual' },
          },
          actors: {
            'huangchao.thss15': { actor: 'huangchao.thss15', name: '黄超', avatarUrl: 'api/personal/actor-avatar/huangchao.thss15' },
            'liyang.112': { actor: 'liyang.112', name: '李洋', avatarUrl: 'api/personal/actor-avatar/liyang.112' },
          },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response(JSON.stringify({
        groups: {
          'custom:1': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
          'custom:2': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
          'custom:3': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
          'custom:4': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
          'custom:5': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
        },
        actors: {
          'huangchao.thss15': { actor: 'huangchao.thss15', name: '黄超', avatarUrl: 'api/personal/actor-avatar/huangchao.thss15' },
          'liyang.112': { actor: 'liyang.112', name: '李洋', avatarUrl: 'api/personal/actor-avatar/liyang.112' },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    })
    vi.stubGlobal('fetch', fetchMock)

    const now = Date.now()
    const s1 = makeSummary('s1', '新镜像引擎性能压测', now - 10_000, {
      initiator: 'huangchao.thss15',
      participants: ['liyang.112'],
      preview: '不应该展示的原始用户输入',
    })
    const s2 = makeSummary('s2', '分组2会话', now - 20_000, { initiator: 'huangchao.thss15' })
    const s3 = makeSummary('s3', '分组3会话', now - 30_000, { initiator: 'huangchao.thss15' })
    const s4 = makeSummary('s4', '分组4空闲会话', now - 40_000, { initiator: 'huangchao.thss15' })
    const s5 = makeSummary('s5', '分组5运行中会话', now - 50_000, { initiator: 'liyang.112', running: true })
    const s6 = makeSummary('s6', '非模型问答', now, { initiator: 'zhangchengchun' })

    const list: SessionListState = {
      phase: 'ready',
      ids: [s1.id, s2.id, s3.id, s4.id, s5.id, s6.id],
      byId: { [s1.id]: s1, [s2.id]: s2, [s3.id]: s3, [s4.id]: s4, [s5.id]: s5, [s6.id]: s6 },
      projectionsBySession: {},
      current: undefined,
    } as SessionListState
    const groups: CustomGroupMembership[] = [
      { id: 'custom:1', name: '分组1', creator: 'huangchao.thss15', sessionIds: [s1.id] },
      { id: 'custom:2', name: '分组2', creator: 'huangchao.thss15', sessionIds: [s2.id] },
      { id: 'custom:3', name: '分组3', creator: 'huangchao.thss15', sessionIds: [s3.id] },
      { id: 'custom:4', name: '分组4空闲', creator: 'huangchao.thss15', sessionIds: [s4.id] },
      { id: 'custom:5', name: '分组5运行中', creator: 'liyang.112', sessionIds: [s5.id] },
      { id: 'custom:96', name: '非模型问答分组', creator: 'zhangchengchun', sessionIds: [s6.id] },
    ]
    const opened: SessionId[] = []
    const createdGroups: string[] = []
    const startedInGroups: string[] = []

    const view = render(
      <ModelLaunchGroupTree
        list={list}
        groups={groups}
        orderBy="updated"
        rowState={{ pinnedSessionIds: [], archivedSessionIds: [], archivedFilter: 'default' }}
        query=""
        useSessionStatus={(() => new Map()) as never}
        useSessionAccess={(() => ({ allow: true })) as never}
        useWorkspaceAccess={(() => ({ allow: true })) as never}
        useRemoteAccess={(() => true) as never}
        usePanelInfo={(() => false) as never}
        open={(id) => { opened.push(id) }}
        onRenameGroup={() => {}}
        onCreateInGroup={(gid) => { startedInGroups.push(gid) }}
        onCreateGroupInProject={(name) => {
          createdGroups.push(name)
          return 'custom:999'
        }}
        onSessionRenameRequest={() => {}}
        onAcknowledge={() => {}}
        onSessionRevealed={() => {}}
        renderSlot={(() => null) as never}
        renderFactorySlot={(() => null) as never}
        useContextMenuOpener={(() => () => {}) as never}
        useContextMenu={(() => ({ open: false, close: () => {}, getTriggerProps: () => ({}), props: {} })) as never}
        t={t as never}
      />,
    )

    await waitFor(() => {
      expect(view.container.querySelector('[data-model-launch-bucket="deepseek-v4-1-flash||261214||TPU7X"]')).not.toBeNull()
    })
    // 默认露前 3 个 + 第 5 个运行中的分组，第 4 个空闲分组被折叠
    expect(view.container.querySelector('[data-model-launch-group="custom:1"]')).not.toBeNull()
    expect(view.container.querySelector('[data-model-launch-group="custom:3"]')).not.toBeNull()
    expect(view.container.querySelector('[data-model-launch-group="custom:4"]')).toBeNull()
    expect(view.container.querySelector('[data-model-launch-group="custom:5"]')).not.toBeNull()
    expect(view.container.textContent).toContain('展开其余 1 个分组')
    expect(view.container.textContent).not.toContain('非模型问答分组')

    // 点开分组 1 展开会话：不展示用户 input，且同时渲染发起人(黄超)和参与人(李洋)两个飞书头像
    const group1Row = view.container.querySelector('[data-model-launch-group="custom:1"] [role="button"]')
    fireEvent.click(group1Row!)
    const sessionRow = view.container.querySelector('[data-model-launch-session="s1"]')
    expect(sessionRow).not.toBeNull()
    expect(sessionRow!.textContent).toContain('新镜像引擎性能压测')
    expect(sessionRow!.textContent).not.toContain('不应该展示的原始用户输入')
    const sessionImgs = [...sessionRow!.querySelectorAll('img')].map(img => img.getAttribute('aria-label'))
    expect(sessionImgs).toContain('黄超 (huangchao.thss15)')
    expect(sessionImgs).toContain('李洋 (liyang.112)')

    // 点击会话触发 open
    fireEvent.click(sessionRow!)
    expect(opened).toEqual([s1.id])

    // 点击展开其余分组后 custom:4 出现
    fireEvent.click(view.container.querySelector('[data-group-overflow]')!)
    expect(view.container.querySelector('[data-model-launch-group="custom:4"]')).not.toBeNull()

    // 打开编辑归属弹窗并保存手工覆盖
    const editBtn = view.container.querySelector('[data-model-launch-group="custom:1"] button[aria-label="修改所属项目"]')!
    fireEvent.click(editBtn)
    const hwInput = view.getByLabelText('硬件形态') as HTMLInputElement
    fireEvent.change(hwInput, { target: { value: 'TK300+H20' } })
    fireEvent.click(view.getByText('保存'))

    await waitFor(() => {
      expect(view.container.querySelector('[data-model-launch-bucket="deepseek-v4-1-flash||261214||TK300+H20"]')).not.toBeNull()
    })

    // 点项目卡片上的 + 弹窗先填分组名称，确认后建组、写入项目归属并打开组内新会话
    const addGroupBtn = view.container.querySelector('[data-project-add-group="deepseek-v4-1-flash||261214||TK300+H20"]')!
    fireEvent.click(addGroupBtn)
    const nameInput = view.getByLabelText('分组名称') as HTMLInputElement
    expect(nameInput.value).toMatch(/^未命名分组-\d{2}-\d{4}-\d{4}$/)
    fireEvent.change(nameInput, { target: { value: 'HPA专项回归' } })
    fireEvent.click(view.getByText('创建分组'))
    await waitFor(() => {
      expect(createdGroups).toEqual(['HPA专项回归'])
      expect(startedInGroups).toEqual(['custom:999'])
    })
  })
})

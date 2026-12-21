/**
 * 覆盖「模型上线」视图的前端纯聚合与搜索过滤规则。
 */
import { describe, expect, it } from 'vitest'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  deriveModelLaunchBuckets,
  hardwareTone,
  type ActorProfile,
  type ModelLaunchMeta,
} from '../src/client/rows/model-launch-buckets.ts'
import type { CustomGroupMembership } from '../src/client/tree.ts'

function sid(id: string): SessionId {
  return brandString<SessionId>(id)
}

function makeSummary(id: string, title: string, updatedAt: number, initiator?: string): SessionSummary {
  return {
    id: sid(id),
    title,
    updatedAt,
    createdAt: updatedAt - 1000,
    blank: false,
    running: false,
    agentAvailable: true,
    formatStatus: 'current',
    projectionValues: initiator === undefined ? {} : { sessionInitiator: initiator },
  } as SessionSummary
}

describe('deriveModelLaunchBuckets', () => {
  const s1 = makeSummary('s1', 'dv8kx 新镜像压测', 3000, 'huangchao.thss15')
  const s2 = makeSummary('s2', '6fkzk 全量准出', 2500, 'theyueli')
  const s3 = makeSummary('s3', 'ds8fx 异构压测', 2800, 'zhangjiaqi.1208')
  const s4 = makeSummary('s4', '底层调用是什么', 9999, 'zhangchengchun')

  const sessionsById: Record<string, SessionSummary> = { s1, s2, s3, s4 }

  const groups: CustomGroupMembership[] = [
    { id: 'custom:97', name: '模型上线测试-2612211435', creator: 'huangchao.thss15', sessionIds: [sid('s1')] },
    { id: 'custom:81', name: 'dpsk1214-tpu-测试准出@theyueli', creator: 'theyueli', sessionIds: [sid('s2')] },
    { id: 'custom:93', name: '模型上线测试-2612202138', creator: 'zhangjiaqi.1208', sessionIds: [sid('s3')] },
    { id: 'custom:96', name: '模型上线测试-2612211155', creator: 'zhangchengchun', sessionIds: [sid('s4')] },
  ]

  const metadataByGroupId: Record<string, ModelLaunchMeta> = {
    'custom:97': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
    'custom:81': { model: 'deepseek-v4-1-flash', version: '261214', hardware: 'TPU7X', source: 'auto' },
    'custom:93': { model: 'doubao-seed-2-5-turbo', version: 'preview', hardware: 'TK300+H20', source: 'auto' },
    // custom:96 无模型元数据，不应出现在「模型上线」视图中
  }

  const actorProfiles: Record<string, ActorProfile> = {
    'huangchao.thss15': { actor: 'huangchao.thss15', name: '黄超', avatarUrl: 'api/personal/actor-avatar/huangchao.thss15' },
    'zhangjiaqi.1208': { actor: 'zhangjiaqi.1208', name: '张佳琪', avatarUrl: 'api/personal/actor-avatar/zhangjiaqi.1208' },
  }

  it('omits groups without model metadata, aggregates by (model, version, hardware), and sorts by recency', () => {
    const buckets = deriveModelLaunchBuckets({
      groups,
      sessionsById,
      metadataByGroupId,
      actorProfiles,
      query: '',
    })
    expect(buckets).toHaveLength(2)
    expect(buckets[0]?.model).toBe('deepseek-v4-1-flash')
    expect(buckets[0]?.hardware).toBe('TPU7X')
    expect(buckets[0]?.tone).toBe('tpu')
    expect(buckets[0]?.groups.map(g => g.membership.id)).toEqual(['custom:97', 'custom:81'])
    expect(buckets[0]?.actors).toEqual(['huangchao.thss15', 'theyueli'])

    expect(buckets[1]?.model).toBe('doubao-seed-2-5-turbo')
    expect(buckets[1]?.hardware).toBe('TK300+H20')
    expect(buckets[1]?.tone).toBe('hetero')
    expect(buckets[1]?.groups.map(g => g.membership.id)).toEqual(['custom:93'])
  })

  it('supports searching by Feishu Chinese name, hardware, or group/session text', () => {
    const byChineseName = deriveModelLaunchBuckets({
      groups,
      sessionsById,
      metadataByGroupId,
      actorProfiles,
      query: '张佳琪',
    })
    expect(byChineseName).toHaveLength(1)
    expect(byChineseName[0]?.groups[0]?.membership.id).toBe('custom:93')

    const byHardware = deriveModelLaunchBuckets({
      groups,
      sessionsById,
      metadataByGroupId,
      actorProfiles,
      query: 'tpu7x',
    })
    expect(byHardware).toHaveLength(1)
    expect(byHardware[0]?.groups).toHaveLength(2)
  })

  it('assigns distinct hardware tones', () => {
    expect(hardwareTone('TPU7X')).toBe('tpu')
    expect(hardwareTone('TK300+H20')).toBe('hetero')
    expect(hardwareTone('TK300')).toBe('tk300')
    expect(hardwareTone('MI355X')).toBe('amd')
    expect(hardwareTone('H30B')).toBe('gpu')
  })
})

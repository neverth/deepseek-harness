/**
 * 覆盖模型上线侧边栏视图 Host 侧核心规则：
 * - 模型名去冗余日期后缀与硬件卡型确定性归一化；
 * - 扫描 `.tmp/<dirName>` 时严格按 `service_id` 匹配实验组 `facts.json`（不误读对照组 `ctl`）；
 * - 同组多轮以最新 `mtime` 的有效 `run.json` 为准，无模型目录返回 `null`；
 * - 飞书头像磁盘缓存（命中/未命中负缓存/路径穿越校验）。
 */
import { mkdtemp, mkdir, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ActorAvatarCache, sanitizeActorId } from '../src/actor-avatars.ts'
import {
  normalizeHardwareList,
  normalizeHardwareToken,
  normalizeModelName,
  scanGroupDirForModelLaunch,
} from '../src/model-launch-scanner.ts'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-mlview-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir !== undefined) await rm(dir, { recursive: true, force: true })
  }
})

describe('model-launch-scanner normalization', () => {
  it('strips redundant trailing 4-digit version suffix from model name', () => {
    expect(normalizeModelName('deepseek-v4-1-flash-1214', '261214')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelName('deepseek-v4-1-flash', '261214')).toBe('deepseek-v4-1-flash')
    expect(normalizeModelName('doubao-seed-2-5-turbo', 'preview')).toBe('doubao-seed-2-5-turbo')
  })

  it('normalizes and canonically orders heterogeneous GPU types', () => {
    expect(normalizeHardwareToken('GOOGLE-TPU7X')).toBe('TPU7X')
    expect(normalizeHardwareToken('TK300-72G')).toBe('TK300')
    expect(normalizeHardwareToken('NVIDIA-H20-SXM5-96GB')).toBe('H20')
    expect(normalizeHardwareToken('AMD-MI355X-288G')).toBe('MI355X')
    expect(normalizeHardwareList(['NVIDIA-H20-SXM5-96GB', 'TK300-72G'])).toBe('TK300+H20')
    expect(normalizeHardwareList(['TK300-72G', 'NVIDIA-H20-SXM5-96GB', 'TK300-64G'])).toBe('TK300+H20')
  })
})

describe('scanGroupDirForModelLaunch', () => {
  it('returns null when directory has no run.json with target.model', async () => {
    const dir = await makeTempDir()
    await writeFile(join(dir, 'notes.md'), 'random note')
    const res = await scanGroupDirForModelLaunch(dir)
    expect(res.meta).toBeNull()
  })

  it('matches facts.json strictly by service_id so control group ctl never overrides exp', async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, 'exp'), { recursive: true })
    await mkdir(join(dir, 'ctl'), { recursive: true })

    await writeFile(join(dir, 'run.json'), JSON.stringify({
      run_id: 'lt-1',
      target: {
        service_id: 'msrv-exp-1',
        model: 'doubao-seed-2-5-flash',
        version: 'preview',
      },
    }))
    await writeFile(join(dir, 'exp', 'facts.json'), JSON.stringify({
      service: {
        service_id: 'msrv-exp-1',
        gpu_types: { 'TK300-72G': 96 },
      },
    }))
    // 对照组 facts.json 更新时间更晚，但 service_id 不同，绝不能被误读
    const ctlPath = join(dir, 'ctl', 'facts.json')
    await writeFile(ctlPath, JSON.stringify({
      service: {
        service_id: 'msrv-ctl-other',
        gpu_types: { 'NVIDIA-H30B-SXM6-288GB': 16 },
      },
    }))
    const future = new Date(Date.now() + 60_000)
    await utimes(ctlPath, future, future)

    const res = await scanGroupDirForModelLaunch(dir)
    expect(res.meta).toEqual({
      model: 'doubao-seed-2-5-flash',
      version: 'preview',
      hardware: 'TK300',
      source: 'auto',
    })
  })

  it('picks the newest run.json when a group has multiple rounds', async () => {
    const dir = await makeTempDir()
    await mkdir(join(dir, 'round1'), { recursive: true })
    await mkdir(join(dir, 'round2'), { recursive: true })

    const r1 = join(dir, 'round1', 'run.json')
    await writeFile(r1, JSON.stringify({
      target: { service_id: 'msrv-old', model: 'deepseek-v4-1-flash-1017', version: '261017', hardware: 'TPU7X' },
    }))
    const past = new Date(Date.now() - 60_000)
    await utimes(r1, past, past)

    const r2 = join(dir, 'round2', 'run.json')
    await writeFile(r2, JSON.stringify({
      target: { service_id: 'msrv-new', model: 'deepseek-v4-1-flash-1214', version: '261214' },
    }))
    await writeFile(join(dir, 'round2', 'facts.json'), JSON.stringify({
      service: { service_id: 'msrv-new', gpu_types: { 'GOOGLE-TPU7X': 16 } },
    }))

    const res = await scanGroupDirForModelLaunch(dir)
    expect(res.meta).toEqual({
      model: 'deepseek-v4-1-flash',
      version: '261214',
      hardware: 'TPU7X',
      source: 'auto',
    })
  })
})

describe('ActorAvatarCache', () => {
  it('rejects unsafe actor identifiers to prevent path traversal', () => {
    expect(sanitizeActorId('liyang.112')).toBe('liyang.112')
    expect(sanitizeActorId('../etc/passwd')).toBeUndefined()
    expect(sanitizeActorId('a/b')).toBeUndefined()
    expect(sanitizeActorId('')).toBeUndefined()
  })

  it('caches fetched avatar PNG and Chinese name on disk and respects negative cache', async () => {
    const dir = await makeTempDir()
    const fakePng = Buffer.alloc(128, 0x89)
    let calls = 0
    const cache = new ActorAvatarCache({
      cacheDir: dir,
      fetcher: async (actor) => {
        calls++
        if (actor === 'liyang.112') return { name: '李洋', png: fakePng }
        return null
      },
    })

    const png = await cache.readAvatarPng('liyang.112')
    expect(png?.length).toBe(128)
    expect(calls).toBe(1)

    // 命中磁盘缓存，不再重复调用外部抓取器
    const profiles = await cache.getProfiles(['liyang.112'])
    expect(profiles['liyang.112']).toEqual({
      actor: 'liyang.112',
      name: '李洋',
      avatarUrl: 'api/personal/actor-avatar/liyang.112',
    })
    expect(calls).toBe(1)

    // 未命中项走负缓存，不反复重试
    expect(await cache.readAvatarPng('unknown.user')).toBeUndefined()
    expect(await cache.readAvatarPng('unknown.user')).toBeUndefined()
    expect(calls).toBe(2)
  })
})

/**
 * 飞书用户头像与中文名本地缓存服务。
 *
 * - 通过本机已登录的 `lark-cli api GET /open-apis/search/v1/user` 拉取中文名与 72×72 PNG 头像；
 * - 落盘缓存到 `$DSH_HOME/cache/actor-avatars/`（命中 7 天 TTL，未命中 10 分钟负缓存）；
 * - 严格校验 actor 字符集防路径穿越，有界并发且失败自动降级，绝不阻塞页面渲染。
 */
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { PERSONAL_ACTOR_AVATAR_PATH, type PersonalActorProfile } from './shared.ts'

const execFileAsync = promisify(execFile)

const SAFE_ACTOR_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/u
const HIT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MISS_TTL_MS = 10 * 60 * 1000
const MAX_CONCURRENT_FETCHES = 3
const CLI_TIMEOUT_MS = 8_000
const IMAGE_TIMEOUT_MS = 8_000

interface CachedProfileRecord {
  readonly name?: string
  readonly hasAvatar: boolean
  readonly fetchedAt: number
}

/** 外部抓取器接口（便于单测注入 mock，不依赖本机 lark-cli）。 */
export type ActorProfileFetcher = (actor: string) => Promise<{
  readonly name?: string
  readonly png?: Buffer
} | null>

/**
 * 校验 actor 字符串是否可安全用于文件名与路由段。
 * @param raw - 原始操作人标识（邮箱前缀）。
 * @returns 合法返回去除空白后的 actor，否则返回 undefined。
 */
export function sanitizeActorId(raw: string): string | undefined {
  const trimmed = raw.trim()
  return SAFE_ACTOR_PATTERN.test(trimmed) ? trimmed : undefined
}

function defaultCacheDir(): string {
  const dshHome = process.env.DSH_HOME?.trim()
  const base = dshHome !== undefined && dshHome !== '' ? dshHome : join(homedir(), '.dsh')
  return join(base, 'cache', 'actor-avatars')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 默认通过本机 `lark-cli` 查询飞书中文名与 72×72 头像 PNG。 */
async function fetchFromLarkCli(actor: string): Promise<{ readonly name?: string; readonly png?: Buffer } | null> {
  let stdout: string
  try {
    const result = await execFileAsync(
      'lark-cli',
      [
        'api',
        'GET',
        '/open-apis/search/v1/user',
        '--params',
        JSON.stringify({ query: actor }),
        '--as',
        'user',
      ],
      { timeout: CLI_TIMEOUT_MS, maxBuffer: 512 * 1024 },
    )
    stdout = result.stdout
  } catch {
    // 本机未安装或未登录 lark-cli 时静默降级为无头像。
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    // 非预期 CLI 输出时静默降级。
    return null
  }
  if (!isPlainRecord(parsed) || parsed.ok !== true || !isPlainRecord(parsed.data)) return null
  const users: readonly unknown[] = Array.isArray(parsed.data.users) ? parsed.data.users : []
  const first = users[0]
  if (!isPlainRecord(first)) return null

  const name = typeof first.name === 'string' && first.name.trim() !== '' ? first.name.trim() : undefined
  const avatar = isPlainRecord(first.avatar) ? first.avatar : undefined
  const avatarUrl = typeof avatar?.avatar_72 === 'string' && avatar.avatar_72.startsWith('http')
    ? avatar.avatar_72
    : undefined

  let png: Buffer | undefined
  if (avatarUrl !== undefined) {
    try {
      const response = await fetch(avatarUrl, {
        signal: AbortSignal.timeout(IMAGE_TIMEOUT_MS),
        headers: { 'user-agent': 'deepseek-harness-personal/1.0' },
      })
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer())
        if (bytes.length > 64) png = bytes
      }
    } catch {
      // 图片下载超时/失败时保留中文名，头像降级为首字母圆标。
    }
  }

  if (name === undefined && png === undefined) return null
  return { ...(name === undefined ? {} : { name }), ...(png === undefined ? {} : { png }) }
}

/** 飞书用户资料与 PNG 头像的磁盘缓存管理器。 */
export class ActorAvatarCache {
  private readonly cacheDir: string
  private readonly profilesPath: string
  private readonly fetcher: ActorProfileFetcher
  private readonly now: () => number
  private loaded = false
  private profiles: Record<string, CachedProfileRecord> = {}
  private readonly inFlight = new Map<string, Promise<CachedProfileRecord>>()
  private activeFetches = 0
  private readonly waitQueue: (() => void)[] = []

  constructor(options?: {
    readonly cacheDir?: string
    readonly fetcher?: ActorProfileFetcher
    readonly now?: () => number
  }) {
    this.cacheDir = options?.cacheDir ?? defaultCacheDir()
    this.profilesPath = join(this.cacheDir, 'profiles.json')
    this.fetcher = options?.fetcher ?? fetchFromLarkCli
    this.now = options?.now ?? (() => Date.now())
  }

  /**
   * 立即返回已缓存的资料映射，并对未命中或过期的 actor 触发非阻塞后台预取。
   * @param rawActors - 需要查询的邮箱前缀列表。
   * @returns 当前可用的用户资料映射（相对路由，兼容反代前缀）。
   */
  /**
   * 将邮箱、邮箱前缀或中文显示名规范化为合法的 actorId（邮箱前缀）。
   * 若传入中文名（如「李洋」），优先在已缓存资料表中反查对应的邮箱前缀，避免侧边栏头像降级。
   */
  async resolveActorId(raw: string | undefined): Promise<string | undefined> {
    if (raw === undefined) return undefined
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    // 处理形如 `李洋(liyang.112/ou_xxx)` 或 `liyang.112@bytedance.com`
    const parenMatch = /\(([a-zA-Z0-9._-]+)(?:\/|@|\))/u.exec(trimmed)
    if (parenMatch?.[1] !== undefined) {
      const fromParen = sanitizeActorId(parenMatch[1])
      if (fromParen !== undefined) return fromParen
    }
    const atIdx = trimmed.indexOf('@')
    const prefixCandidate = atIdx > 0 ? trimmed.slice(0, atIdx) : trimmed
    const direct = sanitizeActorId(prefixCandidate)
    if (direct !== undefined) return direct

    // 中文名或展示名：从本地缓存资料表按 name 精确反查邮箱前缀
    await this.ensureLoaded()
    const lower = trimmed.toLowerCase()
    for (const [actor, record] of Object.entries(this.profiles)) {
      if (record.name !== undefined && record.name.trim().toLowerCase() === lower) {
        return actor
      }
    }
    return undefined
  }

  async getProfiles(rawActors: readonly string[]): Promise<Record<string, PersonalActorProfile>> {
    await this.ensureLoaded()
    const out: Record<string, PersonalActorProfile> = {}
    const current = this.now()
    for (const raw of rawActors) {
      const actor = sanitizeActorId(raw)
      if (actor === undefined || actor in out) continue
      const entry = this.profiles[actor]
      if (entry !== undefined) {
        const ttl = entry.hasAvatar || entry.name !== undefined ? HIT_TTL_MS : MISS_TTL_MS
        if (current - entry.fetchedAt > ttl) {
          void this.refreshActor(actor)
        }
        if (entry.hasAvatar || entry.name !== undefined) {
          out[actor] = this.toPublicProfile(actor, entry)
        }
      } else {
        void this.refreshActor(actor)
      }
    }
    return out
  }

  /**
   * 读取指定 actor 的头像 PNG 字节；若尚未缓存则按需拉取一次。
   * @param rawActor - 邮箱前缀。
   * @returns PNG 二进制缓冲区，失败或不存在时返回 undefined。
   */
  async readAvatarPng(rawActor: string): Promise<Buffer | undefined> {
    const actor = sanitizeActorId(rawActor)
    if (actor === undefined) return undefined
    await this.ensureLoaded()
    const entry = this.profiles[actor]
    const current = this.now()
    const freshHit = entry !== undefined && entry.hasAvatar && current - entry.fetchedAt <= HIT_TTL_MS
    if (freshHit) {
      const cached = await this.readDiskPng(actor)
      if (cached !== undefined) return cached
    }
    if (entry !== undefined && !entry.hasAvatar && current - entry.fetchedAt <= MISS_TTL_MS) {
      return undefined
    }
    const updated = await this.refreshActor(actor)
    if (!updated.hasAvatar) return undefined
    return this.readDiskPng(actor)
  }

  private toPublicProfile(actor: string, record: CachedProfileRecord): PersonalActorProfile {
    // 去掉前导斜杠，确保前端拼成文档相对路径（兼容子路径反代部署）。
    const relativePrefix = PERSONAL_ACTOR_AVATAR_PATH.replace(/^\/+/u, '')
    return {
      actor,
      ...(record.name === undefined ? {} : { name: record.name }),
      ...(record.hasAvatar ? { avatarUrl: `${relativePrefix}/${encodeURIComponent(actor)}` } : {}),
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const raw = await readFile(this.profilesPath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (isPlainRecord(parsed)) {
        const next: Record<string, CachedProfileRecord> = {}
        for (const [key, value] of Object.entries(parsed)) {
          if (sanitizeActorId(key) === undefined || !isPlainRecord(value)) continue
          const fetchedAt = typeof value.fetchedAt === 'number' ? value.fetchedAt : 0
          const hasAvatar = value.hasAvatar === true
          const name = typeof value.name === 'string' && value.name.trim() !== '' ? value.name.trim() : undefined
          next[key] = { ...(name === undefined ? {} : { name }), hasAvatar, fetchedAt }
        }
        this.profiles = next
      }
    } catch {
      // 首次启动尚无缓存文件时保持空表。
    }
  }

  private async readDiskPng(actor: string): Promise<Buffer | undefined> {
    try {
      const buf = await readFile(join(this.cacheDir, `${actor}.png`))
      return buf.length > 64 ? buf : undefined
    } catch {
      // 文件缺失时返回 undefined 交由上层重新抓取或降级。
      return undefined
    }
  }

  private refreshActor(actor: string): Promise<CachedProfileRecord> {
    const existing = this.inFlight.get(actor)
    if (existing !== undefined) return existing
    const task = this.withConcurrencyLimit(async () => {
      const fetched = await this.fetcher(actor)
      let hasAvatar = false
      if (fetched?.png !== undefined && fetched.png.length > 64) {
        try {
          await mkdir(this.cacheDir, { recursive: true })
          await writeFile(join(this.cacheDir, `${actor}.png`), fetched.png)
          hasAvatar = true
        } catch {
          // 写盘失败时不污染内存状态，退化为无头像。
        }
      }
      const record: CachedProfileRecord = {
        ...(fetched?.name === undefined ? {} : { name: fetched.name }),
        hasAvatar,
        fetchedAt: this.now(),
      }
      this.profiles = { ...this.profiles, [actor]: record }
      await this.persistProfiles()
      return record
    }).finally(() => {
      this.inFlight.delete(actor)
    })
    this.inFlight.set(actor, task)
    return task
  }

  private async withConcurrencyLimit<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeFetches >= MAX_CONCURRENT_FETCHES) {
      await new Promise<void>((resolve) => { this.waitQueue.push(resolve) })
    }
    this.activeFetches++
    try {
      return await fn()
    } finally {
      this.activeFetches--
      const next = this.waitQueue.shift()
      if (next !== undefined) next()
    }
  }

  private async persistProfiles(): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true })
      await writeFile(this.profilesPath, `${JSON.stringify(this.profiles, null, 2)}\n`, 'utf8')
    } catch {
      // 缓存写盘失败不影响本次内存返回。
    }
  }
}

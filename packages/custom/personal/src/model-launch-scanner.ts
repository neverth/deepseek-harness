/**
 * 模型上线分组目录（`.tmp/<dirName>`）只读扫描与元数据归一化。
 *
 * 提取原则：
 * 1. 以最新修改时间且含 `target.model` 的 `run.json` 为准；
 * 2. 读取硬件卡型时严格按 `facts.service.service_id === run.target.service_id` 精确匹配，
 *    避免误读同目录下对照组（`ctl`）的 `facts.json`；
 * 3. 模型名与硬件名均做确定性归一化，防止同型号因后缀或顺序不同裂成多个外层分组。
 */
import { readdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { PersonalModelLaunchMeta } from './shared.ts'

const MAX_FACTS_FALLBACK_DEPTH = 3
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'logs', 'charts', 'artifacts', '__pycache__',
  'api-regression', 'perf-sim-prepare', 'aiperf', 'cases', 'traces', 'replay', 'outputs',
])

const HARDWARE_PRIORITY: Readonly<Record<string, number>> = {
  TPU7X: 10,
  TK300: 20,
  H20: 30,
  H30B: 40,
  H30: 45,
  B200: 50,
  H200: 55,
  H100: 60,
  H800: 65,
  MI355X: 70,
  MI300X: 75,
  A3LE: 78,
  A100: 80,
  L20: 85,
}

const KNOWN_BRIEF_HARDWARE: readonly (readonly [RegExp, string])[] = [
  [/\bTPU7X\b/i, 'TPU7X'],
  [/\bTK300(?:-\d+G)?\b/i, 'TK300'],
  [/\b(?:NVIDIA-)?H20(?:-SXM\d)?(?:-\d+GB?)?\b/i, 'H20'],
  [/\b(?:NVIDIA-)?H30B\b/i, 'H30B'],
  [/\b(?:AMD-)?MI355X\b/i, 'MI355X'],
  [/\b(?:NVIDIA-)?B200\b/i, 'B200'],
  [/\b(?:NVIDIA-)?H200\b/i, 'H200'],
  [/\b(?:NVIDIA-)?H100\b/i, 'H100'],
  [/\b(?:NVIDIA-)?H800\b/i, 'H800'],
]

interface RunFileEntry {
  readonly path: string
  readonly dir: string
  readonly mtimeMs: number
}

/** 扫描结果：包含最新时间戳（用于增量缓存判断）和提取出的元数据。 */
export interface GroupScanResult {
  readonly meta: PersonalModelLaunchMeta | null
  readonly mtimeMs: number
}

/**
 * 归一化模型名：当 `model` 末尾重复携带了 `version` 的后 4 位日期后缀（如 `deepseek-v4-1-flash-1214` + `261214`）时，
 * 自动去掉冗余后缀，使 CN / AP 等不同分区注册名自然归并。
 * @param rawModel - 原始模型名。
 * @param rawVersion - 原始版本号。
 * @returns 归一化后的模型名。
 */
export function normalizeModelName(rawModel: string, rawVersion: string): string {
  const model = rawModel.trim()
  const version = rawVersion.trim()
  if (model === '' || version.length < 4) return model
  const tail4 = version.slice(-4)
  if (!/^\d{4}$/u.test(tail4)) return model
  const suffix = `-${tail4}`
  if (model.toLowerCase().endsWith(suffix.toLowerCase()) && model.length > suffix.length + 2) {
    return model.slice(0, -suffix.length)
  }
  return model
}

/**
 * 将单个原始 GPU/卡型字符串归一化为简洁稳定的短标签。
 * @param raw - 原始硬件字符串（如 `NVIDIA-H20-SXM5-96GB`、`TK300-72G`、`GOOGLE-TPU7X`）。
 * @returns 归一化后的短卡型名；无效输入返回空串。
 */
export function normalizeHardwareToken(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed === '') return ''
  if (/tpu7x/iu.test(trimmed)) return 'TPU7X'
  if (/tk300/iu.test(trimmed)) return 'TK300'
  if (/h30b/iu.test(trimmed)) return 'H30B'
  if (/(?:^|[-_\s])h30(?:$|[-_\s])/iu.test(trimmed)) return 'H30'
  if (/(?:^|[-_\s])h20(?:$|[-_\s])/iu.test(trimmed)) return 'H20'
  if (/mi355x/iu.test(trimmed)) return 'MI355X'
  if (/mi300x/iu.test(trimmed)) return 'MI300X'
  if (/a3le/iu.test(trimmed)) return 'A3LE'
  if (/b200/iu.test(trimmed)) return 'B200'
  if (/h200/iu.test(trimmed)) return 'H200'
  if (/h100/iu.test(trimmed)) return 'H100'
  if (/h800/iu.test(trimmed)) return 'H800'
  if (/a100/iu.test(trimmed)) return 'A100'
  if (/(?:^|[-_\s])l20(?:$|[-_\s])/iu.test(trimmed)) return 'L20'
  return trimmed
    .replace(/^(?:NVIDIA|GOOGLE|AMD|INTEL)[-_]/iu, '')
    .replace(/[-_](?:SXM\d|PCIE|NVLINK|\d+GB?)+$/iu, '')
    .toUpperCase()
}

/**
 * 将一组原始卡型归一化、去重并按固定优先级排序拼接（如 `TK300+H20`）。
 * @param rawTypes - 原始卡型列表或包含 `+`/`/`/`, ` 的混合字符串列表。
 * @returns 稳定的硬件形态标识。
 */
export function normalizeHardwareList(rawTypes: readonly string[]): string {
  const tokens = new Set<string>()
  for (const item of rawTypes) {
    for (const part of item.split(/[+,/|]/u)) {
      const normalized = normalizeHardwareToken(part)
      if (normalized !== '') tokens.add(normalized)
    }
  }
  const sorted = [...tokens].sort((a, b) => {
    const pa = HARDWARE_PRIORITY[a] ?? 500
    const pb = HARDWARE_PRIORITY[b] ?? 500
    return pa !== pb ? pa - pb : a.localeCompare(b)
  })
  return sorted.join('+')
}

function asGpuTypeStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() === '' ? [] : [value.trim()]
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '')
  }
  if (isPlainRecord(value)) {
    // 真实 facts.json 中 service.gpu_types 是 `{ "GOOGLE-TPU7X": 16 }` 这样的卡型->卡数映射
    return Object.entries(value)
      .filter(([key, count]) => key.trim() !== '' && (typeof count !== 'number' || count > 0))
      .map(([key]) => key.trim())
  }
  return []
}

function asNonEmptyString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function statMtime(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath)
    return Math.trunc(info.mtimeMs)
  } catch {
    // 文件不存在或无权访问时返回 0。
    return 0
  }
}

/**
 * 仅查分组目录深度 0 与深度 1 的 `run.json`（不遍历压测/回归产物深层目录，速度提升 60 倍以上）。
 */
async function discoverRunJsonShallow(rootDir: string): Promise<{ readonly runFiles: RunFileEntry[]; readonly maxMtimeMs: number }> {
  const runFiles: RunFileEntry[] = []
  let maxMtimeMs = await statMtime(rootDir)
  const rootRun = join(rootDir, 'run.json')
  const rootRunMtime = await statMtime(rootRun)
  if (rootRunMtime > 0) {
    runFiles.push({ path: rootRun, dir: rootDir, mtimeMs: rootRunMtime })
    if (rootRunMtime > maxMtimeMs) maxMtimeMs = rootRunMtime
  }
  let entries
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    // 目录不可读时直接返回已发现项。
    return { runFiles, maxMtimeMs }
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || SKIP_DIRS.has(entry.name)) continue
    const childDir = join(rootDir, entry.name)
    const childRun = join(childDir, 'run.json')
    const childMtime = await statMtime(childRun)
    if (childMtime > 0) {
      runFiles.push({ path: childRun, dir: childDir, mtimeMs: childMtime })
      if (childMtime > maxMtimeMs) maxMtimeMs = childMtime
    }
  }
  runFiles.sort((a, b) => b.mtimeMs - a.mtimeMs)
  return { runFiles, maxMtimeMs }
}

async function readMatchingFactsHardware(factsPath: string, serviceId: string): Promise<string> {
  const factsJson = await readJsonSafe(factsPath)
  const service = factsJson !== undefined && isPlainRecord(factsJson.service) ? factsJson.service : undefined
  if (service === undefined || asNonEmptyString(service.service_id) !== serviceId) return ''
  return normalizeHardwareList([
    ...asGpuTypeStrings(service.gpu_types),
    ...asGpuTypeStrings(service.gpu_type),
  ])
}

/**
 * 优先直读 `exp-env-check/facts.json` 等固定路径；仅未命中时才做有界浅扫描。
 */
async function findExperimentHardware(runDir: string, rootDir: string, serviceId: string): Promise<string> {
  const directCandidates = [
    join(runDir, 'exp-env-check', 'facts.json'),
    join(runDir, 'facts.json'),
    join(runDir, 'exp', 'facts.json'),
    ...(runDir === rootDir ? [] : [join(rootDir, 'exp-env-check', 'facts.json')]),
  ]
  for (const candidate of directCandidates) {
    const hw = await readMatchingFactsHardware(candidate, serviceId)
    if (hw !== '') return hw
  }

  // 少数旧轮次 facts.json 位于子目录，有界浅扫描并跳过海量压测产物目录
  const found: { path: string; mtimeMs: number }[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > MAX_FACTS_FALLBACK_DEPTH) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      // 忽略不可读子目录。
      return
    }
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && depth < MAX_FACTS_FALLBACK_DEPTH) {
          await walk(join(dir, entry.name), depth + 1)
        }
        continue
      }
      if (entry.isFile() && entry.name === 'facts.json') {
        const fullPath = join(dir, entry.name)
        const mtimeMs = await statMtime(fullPath)
        found.push({ path: fullPath, mtimeMs })
      }
    }
  }
  await walk(runDir, 0)
  if (found.length === 0 && runDir !== rootDir) {
    await walk(rootDir, 0)
  }
  found.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const item of found) {
    const hw = await readMatchingFactsHardware(item.path, serviceId)
    if (hw !== '') return hw
  }
  return ''
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return isPlainRecord(parsed) ? parsed : undefined
  } catch {
    // 损坏或正在写入中的半成品 JSON 跳过。
    return undefined
  }
}

async function fallbackHardwareFromBrief(runDir: string): Promise<string> {
  let content: string
  try {
    content = await readFile(join(runDir, 'brief.md'), 'utf8')
  } catch {
    // 缺少 brief.md 时返回空。
    return ''
  }
  const head = content.split('\n').slice(0, 50).join('\n')
  const matched: string[] = []
  for (const [pattern, label] of KNOWN_BRIEF_HARDWARE) {
    if (pattern.test(head)) matched.push(label)
  }
  return normalizeHardwareList(matched)
}

/**
 * 仅查询分组目录下关键文件的最新 `mtimeMs`，供增量缓存快速判断是否需要重解析。
 * @param groupDir - 分组对应的 `.tmp/<dirName>` 绝对路径。
 * @returns 最新修改时间戳；目录不存在或无关键文件时返回 0。
 */
export async function probeGroupDirMtime(groupDir: string): Promise<number> {
  const discovered = await discoverRunJsonShallow(groupDir)
  return discovered.maxMtimeMs
}

/**
 * 扫描分组的 `.tmp/<dirName>` 目录，提取该分组最新的 `(model, version, hardware)` 元数据。
 * @param groupDir - 分组对应的 `.tmp/<dirName>` 绝对路径。
 * @returns 提取到的元数据及目录最大 `mtimeMs`；识别不到具体模型时 `meta` 为 `null`。
 */
export async function scanGroupDirForModelLaunch(groupDir: string): Promise<GroupScanResult> {
  const discovered = await discoverRunJsonShallow(groupDir)
  if (discovered.runFiles.length === 0) {
    return { meta: null, mtimeMs: discovered.maxMtimeMs }
  }

  for (const runFile of discovered.runFiles) {
    const runJson = await readJsonSafe(runFile.path)
    if (runJson === undefined) continue
    const target = isPlainRecord(runJson.target) ? runJson.target : undefined
    const rawModel = asNonEmptyString(target?.model)
    if (rawModel === '') continue

    const version = asNonEmptyString(target?.version)
    const serviceId = asNonEmptyString(target?.service_id)
    const model = normalizeModelName(rawModel, version)

    // 1. 优先读 run.json.target 中显式记录的硬件字段
    let hardware = normalizeHardwareList([
      ...asGpuTypeStrings(target?.hardware),
      ...asGpuTypeStrings(target?.gpu_types),
      ...asGpuTypeStrings(target?.gpu_type),
    ])

    // 2. 否则按 service_id 精确匹配同目录实验组 facts.json（绝不误读对照组 ctl）
    if (hardware === '' && serviceId !== '') {
      hardware = await findExperimentHardware(runFile.dir, groupDir, serviceId)
    }

    // 3. 兼容早期缺少 facts.json gpu_types 的极少数旧目录：从 brief.md 头部兜底识别
    if (hardware === '') {
      hardware = await fallbackHardwareFromBrief(runFile.dir)
    }

    return {
      meta: {
        model,
        version: version || 'default',
        hardware: hardware || 'unknown',
        source: 'auto',
      },
      mtimeMs: discovered.maxMtimeMs,
    }
  }

  return { meta: null, mtimeMs: discovered.maxMtimeMs }
}

#!/usr/bin/env node
/**
 * project-assistant 精简控制 CLI（直调 DSH 宿主 `/api/personal/project/*`）。
 *
 * 零外部依赖，自动按 `$DSH_WEB_URL` 与 `$DSH_WEB_LOG` 换取本地认证 cookie。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const BASE_URL = (process.env.DSH_WEB_URL?.trim() || 'http://10.37.242.122:3096').replace(/\/+$/, '')
const LOG_PATH = process.env.DSH_WEB_LOG?.trim()
  || (BASE_URL.includes(':3096')
    ? join(homedir(), '.mine', 'logs', 'dsh-web-3096.out.log')
    : join(homedir(), '.mine', 'logs', 'dsh-web.out.log'))

function readLatestAuthUrl(logPath) {
  if (!logPath || !existsSync(logPath)) return null
  try {
    const lines = readFileSync(logPath, 'utf8').split(/\r?\n/)
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/https?:\/\/\S+/)
      if (m) return m[0]
    }
  } catch {}
  return null
}

async function resolveCookie() {
  if (process.env.DSH_WEB_AUTH_COOKIE?.trim()) return process.env.DSH_WEB_AUTH_COOKIE.trim()
  const authUrl = process.env.DSH_WEB_AUTH_URL?.trim() || readLatestAuthUrl(LOG_PATH)
  if (!authUrl || !authUrl.includes('?token=')) return ''
  try {
    if (new URL(authUrl).origin !== new URL(BASE_URL).origin) return ''
    const res = await fetch(authUrl, { method: 'GET', redirect: 'manual' })
    const raw = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()[0]
      : res.headers.get('set-cookie')
    return raw ? String(raw).split(';', 1)[0].trim() : ''
  } catch {
    return ''
  }
}

async function api(path, { method = 'GET', body } = {}) {
  const cookie = await resolveCookie()
  const headers = { Origin: BASE_URL }
  if (cookie) headers.Cookie = cookie
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let parsed
  try {
    parsed = text ? JSON.parse(text) : {}
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`)
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${parsed?.message || text.slice(0, 300)}`)
  }
  return parsed
}

function parseFlags(argv) {
  const flags = {}
  const pos = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next
        i++
      } else {
        flags[key] = true
      }
    } else {
      pos.push(arg)
    }
  }
  return { flags, pos }
}

/** 解析 `model/version/hardware` 或 `model|version|hardware` 三元组。 */
function parseProjectTriplet(raw) {
  if (!raw || typeof raw !== 'string') return null
  const sep = raw.includes('|') ? '|' : '/'
  const parts = raw.split(sep).map((s) => s.trim()).filter(Boolean)
  if (parts.length < 2) return null
  if (parts.length === 2) return { model: parts[0], version: 'default', hardware: parts[1] }
  return { model: parts[0], version: parts[1], hardware: parts.slice(2).join('/') }
}

function resolveProjectFlags(flags) {
  if (flags.model && flags.hardware) {
    return {
      model: String(flags.model).trim(),
      version: String(flags.version ?? 'default').trim() || 'default',
      hardware: String(flags.hardware).trim(),
    }
  }
  return parseProjectTriplet(flags.project) || parseProjectTriplet(flags['project-key'])
}

function buildSelectorQuery(flags) {
  const q = new URLSearchParams()
  if (flags.session) q.set('sessionId', String(flags.session))
  if (flags.group) q.set('groupId', String(flags.group))
  if (flags.chat) q.set('chatId', String(flags.chat))
  const proj = resolveProjectFlags(flags)
  if (proj) {
    q.set('model', proj.model)
    q.set('version', proj.version)
    q.set('hardware', proj.hardware)
  } else if (flags['project-key']) {
    q.set('projectKey', String(flags['project-key']))
  }
  return q
}

function printJson(data) {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  const { flags, pos } = parseFlags(rest)

  switch (cmd) {
    case 'map': {
      const q = flags.all ? new URLSearchParams() : buildSelectorQuery(flags)
      if (flags.markdown) q.set('format', 'markdown')
      const data = await api(`/api/personal/project/map${q.toString() ? `?${q}` : ''}`)
      if (flags.markdown && data.markdown) process.stdout.write(`${data.markdown}\n`)
      else printJson(data)
      return
    }

    case 'messages': {
      const q = buildSelectorQuery(flags)
      if (flags.limit) q.set('limit', String(flags.limit))
      if (flags.before) q.set('before', String(flags.before))
      if (flags['no-feishu']) q.set('includeFeishu', 'false')
      printJson(await api(`/api/personal/project/human-messages?${q}`))
      return
    }

    case 'digest': {
      const sid = pos[0] || flags.session
      if (!sid) throw new Error('Usage: project-ctl.mjs digest <sessionId> [--turns 10]')
      const q = new URLSearchParams({ sessionId: String(sid) })
      if (flags.turns) q.set('maxTurns', String(flags.turns))
      printJson(await api(`/api/personal/project/session-digest?${q}`))
      return
    }

    case 'dispatch': {
      const prompt = String(flags.prompt ?? '').trim()
      if (!prompt) throw new Error('Usage: project-ctl.mjs dispatch --prompt <text> [--session|--group|--project]')
      const project = resolveProjectFlags(flags)
      const body = {
        prompt,
        ...(flags.session ? { sessionId: String(flags.session) } : {}),
        ...(flags.group ? { targetGroupId: String(flags.group) } : {}),
        ...(flags['group-name'] ? { newGroupName: String(flags['group-name']) } : {}),
        ...(flags.title ? { title: String(flags.title) } : {}),
        ...(flags.cwd ? { cwd: String(flags.cwd) } : {}),
        ...(flags.sender ? { sender: String(flags.sender) } : {}),
        ...(flags['project-key'] ? { projectKey: String(flags['project-key']) } : {}),
        ...(project ? { project } : {}),
      }
      printJson(await api('/api/personal/project/dispatch', { method: 'POST', body }))
      return
    }

    case 'answer': {
      const sid = pos[0] || flags.session
      if (!sid) throw new Error('Usage: project-ctl.mjs answer <sessionId> [--call-id <id>] [--answers-json <json>] [--text <str>]')
      const body = {
        sessionId: String(sid),
        ...(flags['call-id'] ? { callId: String(flags['call-id']) } : {}),
        ...(flags['answers-json'] ? { answers: JSON.parse(String(flags['answers-json'])) } : {}),
        ...(flags.text ? { textFallback: String(flags.text) } : {}),
        ...(flags.sender ? { sender: String(flags.sender) } : {}),
      }
      printJson(await api('/api/personal/project/answer-question', { method: 'POST', body }))
      return
    }

    case 'bindings': {
      const sub = pos[0] || 'list'
      if (sub === 'list') {
        printJson(await api('/api/personal/project/bindings'))
        return
      }
      if (sub === 'bind') {
        const project = resolveProjectFlags(flags)
        if (!flags.chat || !project) {
          throw new Error(
            'Usage: project-ctl.mjs bindings bind --chat <oc_xxx> (--project <m/v/h> | --model <m> --version <v> --hardware <h>) [--label <名称>] [--bot <cli_xxx>] [--botmux-sid <sid>]',
          )
        }
        printJson(await api('/api/personal/project/bindings', {
          method: 'POST',
          body: {
            action: 'bind',
            chatId: String(flags.chat),
            model: project.model,
            version: project.version,
            hardware: project.hardware,
            ...(flags.label ? { chatLabel: String(flags.label) } : {}),
            ...(flags.bot ? { larkAppId: String(flags.bot) } : {}),
            ...(flags['botmux-sid'] ? { botmuxSessionId: String(flags['botmux-sid']) } : {}),
          },
        }))
        return
      }
      if (sub === 'label') {
        if (!flags.chat || !flags.label) {
          throw new Error('Usage: project-ctl.mjs bindings label --chat <oc_xxx> --label "<名称>"')
        }
        printJson(await api('/api/personal/project/bindings', {
          method: 'POST',
          body: {
            action: 'label',
            chatId: String(flags.chat),
            chatLabel: String(flags.label),
          },
        }))
        return
      }
      if (sub === 'unbind') {
        if (!flags.chat) {
          throw new Error('Usage: project-ctl.mjs bindings unbind --chat <oc_xxx>')
        }
        printJson(await api('/api/personal/project/bindings', {
          method: 'POST',
          body: {
            action: 'unbind',
            chatId: String(flags.chat),
          },
        }))
        return
      }
      throw new Error(`Unknown bindings subcommand: ${sub}`)
    }

    case 'followups': {
      const sub = pos[0] || 'list'
      if (sub === 'list') {
        const q = buildSelectorQuery(flags)
        if (flags.status) q.set('status', String(flags.status))
        printJson(await api(`/api/personal/project/followups${q.toString() ? `?${q}` : ''}`))
        return
      }
      if (sub === 'add') {
        const title = String(flags.title ?? '').trim()
        if (!title) {
          throw new Error('Usage: project-ctl.mjs followups add --title "<标题>" (--due <ISO时间> | --in-minutes <N>) [--session|--chat|--group] [--owner <人名>]')
        }
        printJson(await api('/api/personal/project/followups', {
          method: 'POST',
          body: {
            action: 'add',
            ...(flags.session ? { sessionId: String(flags.session) } : {}),
            ...(flags.chat ? { chatId: String(flags.chat) } : {}),
            ...(flags.group ? { groupId: String(flags.group) } : {}),
            title,
            ...(flags.due ? { dueAt: String(flags.due) } : {}),
            ...(flags['in-minutes'] ? { inMinutes: Number(flags['in-minutes']) } : {}),
            ...(flags.owner ? { owner: String(flags.owner) } : {}),
            ...(flags.note ? { note: String(flags.note) } : {}),
          },
        }))
        return
      }
      if (sub === 'done' || sub === 'cancel' || sub === 'reopen') {
        const id = pos[1] || flags.id
        if (!id) throw new Error(`Usage: project-ctl.mjs followups ${sub} <id>`)
        printJson(await api('/api/personal/project/followups', {
          method: 'POST',
          body: { action: sub, id: String(id) },
        }))
        return
      }
      throw new Error(`Unknown followups subcommand: ${sub}`)
    }

    case 'patrol': {
      printJson(await api('/api/personal/project/supervisor/check', {
        method: 'POST',
        body: {
          ...(flags['project-key'] ? { projectKey: String(flags['project-key']) } : {}),
          dryRun: Boolean(flags['dry-run']),
        },
      }))
      return
    }

    default:
      process.stderr.write([
        'Usage: project-ctl.mjs <command> [options]',
        'Commands: map | messages | digest | dispatch | answer | bindings | followups | patrol',
      ].join('\n') + '\n')
      process.exit(1)
  }
}

main().catch((err) => {
  process.stderr.write(`[project-ctl] ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})

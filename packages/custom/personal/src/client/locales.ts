/** 个人插件文案字典（仅维护中英，个人 fork 不背 8 语种维护税）。 */

export const en = {
  'deployment.current': 'Current deployment: {{name}}',
  'deployment.switch': 'Switch to {{name}}',
  'regenerate': 'Refresh title',
  'regenerate.pending': 'Refreshing…',
  'regenerate.confirmed': 'Title updated',
} as const

export type PersonalLocaleKey = keyof typeof en

export const zh: Record<PersonalLocaleKey, string> = {
  'deployment.current': '当前部署：{{name}}',
  'deployment.switch': '切换到 {{name}}',
  'regenerate': '刷新标题',
  'regenerate.pending': '刷新中…',
  'regenerate.confirmed': '标题已更新',
}

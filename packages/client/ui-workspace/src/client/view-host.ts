/**
 * 侧边栏视图定时快照备份：浏览器仍以本地 localStorage 为事实源，每 5 分钟通过
 * 个人外挂插件路由 `/api/personal/view-snapshot` 推送到 Host 侧持久化备份（脱离 workspace-controller）。
 */
import type { WorkspaceViewInstance } from './stores.ts'

const SNAPSHOT_INTERVAL_MS = 5 * 60_000
const VIEW_SNAPSHOT_ENDPOINT = '/api/personal/view-snapshot'

/**
 * 启动定时推送器，插件卸载时返回 disposer 清理定时器。
 * @param view - 浏览器侧边栏视图 store 实例。
 */
export function mirrorViewSnapshots(view: WorkspaceViewInstance): () => void {
  const timer = setInterval(() => {
    void saveSnapshot(view)
  }, SNAPSHOT_INTERVAL_MS)
  return () => { clearInterval(timer) }
}

async function saveSnapshot(view: WorkspaceViewInstance): Promise<void> {
  try {
    const response = await fetch(VIEW_SNAPSHOT_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document: view.getSnapshot() }),
    })
    if (!response.ok) {
      console.error('[ui-workspace] saving the Host view snapshot failed:', response.status)
    }
  } catch (error) {
    // 备份失败不影响前端正常渲染，下次定时再试
    console.error('[ui-workspace] saving the Host view snapshot failed:', error)
  }
}

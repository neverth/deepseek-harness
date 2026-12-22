#!/home/liyang.112/.local/share/mise/installs/node/24.24.0/bin/node
/**
 * Botmux `cliId: "dsh"` 的 Route X 瘦代理可执行入口。
 *
 * 说明：shebang 直接指向 node 解释器（不经 bash 包装），且不关闭继承的 fd=3，
 * 以满足 botmux v3.83.1 的 `/proc` 进程树与 attestation 校验。
 */
import { buildDumpConfigYaml, DshWebProxyServer } from '../src/proxy-server.mjs'

const argv = process.argv.slice(2)

if (argv.includes('--dump-config')) {
  process.stdout.write(buildDumpConfigYaml())
  process.exit(0)
}

const server = new DshWebProxyServer()
process.on('SIGTERM', () => {
  void server.shutdownAndCleanup(false)
})
process.on('SIGINT', () => {
  void server.shutdownAndCleanup(false)
})
server.start()

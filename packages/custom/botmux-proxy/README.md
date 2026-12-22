# @deepseek-ai/dsh-custom-botmux-proxy

极薄无状态飞书通道代理：将 Botmux（`cliId: "dsh"`）的飞书消息实时通过 stdio JSON-RPC 2.0 透传到运行中的 `dsh-web` 实例（单真相源），状态、分组路由与项目协同逻辑完全留在 DSH 宿主层与 `project-assistant` Skill 中。

## 核心组件

- `bin/dsh-web-proxy.mjs`：供 Botmux `cliPathOverride` 调用的可执行 stdio JSON-RPC 2.0 无状态通道入口。
  - 支持 `--dump-config` 与 6 个 JSON-RPC 请求（`initialize` / `session/resume` / `session/working-directory/get|set` / `session/prompt` / `shutdown`）。
  - 每轮 `session/prompt` 动态调用宿主 `POST /api/personal/project/route-chat` 获取最新未归档会话与目标 `webUrl`，本地不持久化任何会话或路由文件。
  - 清洗 Botmux XML 外壳：过滤话题根消息误引用、剥除残留 `@bot`、展开显式引用消息，并在末尾附单行 `[飞书元信息: ...]`（含 `chat` / `bot` / `botmux_sid`）。
  - 通过 `/api/remote.mux` 双流订阅（`session/observeEvent` + `session/observeState`）并按 `requestId` 严格隔离网页并发与宿主 `[系统感知]` 轮次（`WAITING_SPLICE -> QUEUED -> ACTIVE`）。
  - 出口自动将同源裸 DSH URL 及 `[http://...](http://...)` 规整为 `[打开 DSH 会话](url)`（跳过代码块与已有可读标题），并在回复末尾统一附一行 `[打开 DSH 会话](webUrl)`。
  - 区分「活跃轮次被飞书中断（补发 `session/cancel`）」与「闲置挂起退出（绝不中断 `dsh-web` 后台任务）」。
- `src/dsh-client.mjs`：零外部依赖 `dsh-web` 客户端，支持从启动日志 `?token=` 换取认证 cookie、401/403 自动刷新重试以及 `/api/remote.mux` 自动重连。

## 环境变量

| 变量 | 默认值 | 说明 |
|---|---|---|
| `DSH_WEB_URL` | 从日志解析或 `http://10.37.242.122:3096` | 目标 `dsh-web` 基地址 |
| `DSH_WEB_LOG` | `~/.mine/logs/dsh-web-3096.out.log` | 目标 `dsh-web` 启动日志（自动提取 `?token=` 换 cookie） |
| `DSH_WEB_AUTH_COOKIE` | 无 | 可选：显式认证 Cookie（跳过日志自动换取） |
| `DSH_WEB_AUTH_URL` | 无 | 可选：显式 `?token=` 认证 URL |
| `DSH_PROXY_CANCEL_ON_ABORT` | `1` | 活跃轮次中被飞书中断时是否向 `dsh-web` 补发 `session/cancel`（设 `0` 可关闭） |
| `BOTMUX_CHAT_ID` | 无 | 由 Botmux 注入的飞书群/会话 ID（透传至 `route-chat` 与 `[飞书元信息]`） |
| `BOTMUX_CHAT_TYPE` | 无 | 由 Botmux 注入的会话类型（`group` / `p2p` 等） |
| `BOTMUX_CHAT_NAME` | 无 | 可选：由 Botmux 注入的飞书群名称（透传为 `chatLabel`） |
| `BOTMUX_LARK_APP_ID` | 无 | 由 Botmux 注入的机器人 App ID（透传至 `route-chat` 与 `[飞书元信息]`） |

## 运行测试

```bash
cd packages/custom/botmux-proxy && node --test tests/*.test.mjs
```

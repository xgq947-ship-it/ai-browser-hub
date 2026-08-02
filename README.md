# AI Browser Hub

AI Browser Hub 是三开 AI 桌面应用共用的本机浏览器运行时。它解决三个问题：不同 App 不再各开一个 Chrome、Gemini 等站点只需在共享 Profile 登录一次、卸载任一 App 不会删除其他 App 仍在使用的登录态。

用户不需要单独下载或配置 Hub。每个 App 安装包都内置一个经过固定版本校验的 Hub 载荷；App 首次启动时静默安装/升级到当前用户目录，后续 App 直接复用。唯一外部前置条件是官方稳定版 Google Chrome。

独立仓库只用于源码、协议和版本管理，不代表一个需要用户单独安装的产品。业务 App 的构建流程会下载固定版本载荷并放进自己的安装包。

## 本机目录

- macOS：`~/Library/Application Support/SankaiAI/AI Browser Hub`
- Windows：`%LOCALAPPDATA%\SankaiAI\AI Browser Hub`
- 共享登录资料：`data/profile-v1`
- 控制面状态：`runtime/hub-state.json`
- 版本目录：`install/versions/<version>`

Hub 只监听 `127.0.0.1` 的随机端口，状态文件包含随机访问令牌并限制为当前用户读取。Chrome 调试端口同样随机分配；应用不得硬编码 9222、19222 或 19223。

## 接入约定

完整接入清单见 [`docs/app-integration.md`](docs/app-integration.md)，控制协议见 [`docs/protocol-v1.md`](docs/protocol-v1.md)。

应用安装包内置与自身兼容的 `payload-<platform>-<arch>`。启动时调用 Node SDK 的 `ensureHub(payloadDir)`，之后通过租约使用浏览器：

```js
import { ensureHub, withBrowserLease } from './browser-hub-payload/server/sdk/node.mjs'

const hub = await ensureHub(browserHubPayloadDir)
const result = await withBrowserLease(hub, {
  appId: 'com.example.my-app',
  taskId: crypto.randomUUID(),
  provider: 'gemini',
  pageKey: 'gemini:main'
}, async (browser, lease, page) => {
  // browser.cdpEndpoint 只在当前租约内有效。
  // page 非空表示可复用的托管标签：附着 page.targetId，而不是另开一个。
  return runAutomation(browser.cdpEndpoint, page?.targetId)
})
```

登录按钮调用 `hub.openLogin('https://gemini.google.com/app')`。登录窗口是普通可见 Chrome，不带 CDP 和自动化参数；后台任务默认无头。存在其他 App 的活动租约时，Hub 会拒绝切换登录模式，避免中断任务。

应用必须每 25 秒心跳，并在任务完成后释放租约。SDK 的 `withBrowserLease` 已包含这两步。受信任客户端可用 `page.register` 把自己明确创建的 CDP target 绑定到租约；Hub 只在任务边界管理这些已注册页面，绝不扫描或关闭未注册的用户页面。

注册页面在任务后保温 30 秒，便于连续生成复用：`browser.acquire` 会在响应的 `page` 字段里给出本 App 该 `pageKey` 的可复用 `targetId`，客户端附着它而不是另开标签 —— 每个任务一个进程的 App 只能靠这个字段找回上一次的标签。同一 `appId + pageKey` 的并发任务按申请顺序进入 FIFO 队列，一次只允许一个租约驱动标签；Node/Python SDK 会自动通过 `page.claim` 等待并在长轮询间续租。不同 `pageKey` 仍可并发执行。同一页面累计 50 次任务或存活两小时后在领取边界回收，任务不会跑在正要重建的那一页上。注册页默认最多 12 个，达到上限时按「已到期优先、其次最久未用」淘汰所需的最少数量，不牵连其他 App 的保温页。守护进程退出前会关掉自己仍持有的已释放托管页；若守护进程被强制杀死（SIGKILL、断电）来不及清理，继任守护进程会在启动时读取持久化的 targetId 清单，仅当存活的共享 Chrome PID 与记录一致时关掉这些孤儿托管页，PID 不符则说明那个 Chrome 已随标签一并消失、绝不误关任何页面。最后一个租约释放 60 秒后关闭 Chrome，小型 Hub 守护进程保留以便下次快速接入。页面治理由 acquire/claim/register/release 事件和单次到期定时器触发，不运行周期性标签巡检，也不创建监控标签。守护进程把生命周期事件写入 `runtime/hub.log`（仅记录 targetId、租约/应用 ID、PID 与计数，绝不含 URL、Cookie 或访问令牌）。

## 开发与发布

```bash
npm test
npm run payload
npm run smoke:daemon
```

版本标签 `v*` 由 GitHub Actions 在 macOS arm64/x64 与 Windows x64 上构建载荷，并发布 ZIP 与 SHA-256。Release 还包含 `AI-Browser-Hub-<tag>-release.json` 机器可读清单，业务 App 的自动同步工作流把其中的精确版本与 SHA-256 写入自身锁文件。载荷包含固定 Node.js 运行时及其许可证；安装包仍按锁文件构建，不在用户电脑上临时下载，也不直接依赖会变化的 `latest`。

共享 Profile 不从旧项目目录自动复制 Cookie。首次迁移需要用户在新共享 Profile 登录一次；旧 Profile 原样保留，便于回退。

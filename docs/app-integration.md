# 新 App 接入规范

## 用户体验

用户只安装业务 App，不安装 AI Browser Hub。业务 App 的 macOS/Windows 安装包必须内置固定版本 Hub 载荷，首次启动时由 SDK 静默安装到当前用户目录。机器上已经存在更高版本时不得降级。

唯一外部前置条件是官方稳定版 Google Chrome。不得要求用户配置端口、Profile、Node、环境变量或后台服务。

## 必做步骤

1. 为 App 分配永久且唯一的反向域名 `appId`，例如 `com.example.videoapp`。
2. CI 从 Hub 的固定 Release 下载当前平台载荷，并打进业务 App 的 resources。业务 App 应把
   Release 中的机器可读清单同步为仓库内单一锁文件，按其中的精确版本和 SHA-256 构建；
   不要在构建时直接使用会变化的 `latest`。
3. 桌面主进程启动业务后端前调用 `ensureHub(payloadDir)`；不要让 Python/页面层负责安装 Hub。
4. 每次浏览器任务通过 Node/Python SDK 调用 `browser.acquire`，使用唯一 `taskId` 和稳定 `pageKey`。SDK 会在同一 `appId + pageKey` 繁忙时自动通过 `page.claim` 按 FIFO 等待并续租；取得使用权后，`page` 非空时附着 `page.targetId`，为空时才新建标签，随后调用 `page.register` 确认归属；任务期间每 25 秒心跳，`finally` 中释放。直接调用 RPC 的客户端必须按 `pageClaim` 执行同样的等待协议，不得在排队时创建或驱动标签。
5. 只在用户主动点击登录时调用 `auth.openLogin`。后台任务必须使用 Hub 返回的无头 CDP。
6. App 退出和卸载只释放本 App 租约，不关闭 Chrome、不删除共享目录。

Node 主进程直接使用 `server/sdk/node.mjs`。Python 后端可在主进程确保 Hub 已启动后使用 `server/sdk/python/browser_hub.py`。

## 禁止事项

- 不得硬编码 9222、19222 或任意控制/CDP 端口。
- 不得创建 App 私有 Chrome Profile，或读取用户日常 Chrome Profile。
- 不得启动第二个共享 Chrome，也不得调用 `taskkill chrome`、`pkill Chrome` 等宽泛关闭命令。
- 不得复制、导出或上传 Cookie、Token 和本机登录资料。
- 不得按 URL 猜测标签归属；每个 App/Provider 使用自己的 `window.name`、Hash 或 `sessionStorage` 标记，只清理自己明确拥有的重复标签。
- 不得在存在活动租约时切换可见登录模式或强制升级 Hub。

## 发布门槛

至少验证：两个 App 同时申请租约时返回同一 Chrome PID/CDP；一方退出不影响另一方；同一 `appId + pageKey` 的重叠任务严格 FIFO 串行且排队期间持续心跳；不同 `pageKey` 可并发；注册页面不会随任务数增长；连续任务命中 `page` 复用而不新建标签；未注册用户页面永不被清理；最后租约释放 60 秒后 Chrome 回收；首次登录后两个 App 都能判定登录态；旧 App 不会降级新 Hub；macOS arm64/x64 与 Windows x64 均由原生 CI runner 构建。

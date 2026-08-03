# 本机协议 v1

Hub 仅监听 `127.0.0.1` 随机端口。客户端从当前用户共享目录的 `runtime/hub-state.json` 读取端口、实例 ID 和随机 Bearer Token；状态文件不得进入日志、项目文件或网络请求。

`GET /health` 无鉴权，只返回 Hub 名称、版本、协议版本、实例 ID 和 PID。所有控制调用使用 `POST /rpc`：

```json
{"method":"browser.acquire","params":{"appId":"com.example.app","taskId":"uuid"}}
```

当前方法：

| 方法 | 用途 |
|---|---|
| `hub.hello` | 读取 Hub、协议和实例版本 |
| `browser.acquire` | 获取后台 Chrome/CDP 与租约 |
| `browser.heartbeat` | 延长租约 |
| `browser.release` | 释放租约 |
| `page.claim` | 按 FIFO 等待当前租约取得页面使用权 |
| `page.register` | 把客户端明确拥有的 CDP target 绑定到当前租约 |
| `browser.status` | 读取浏览器模式及活动租约 |
| `auth.openLogin` | 用户主动打开普通可见登录窗口 |
| `hub.shutdown` | 无活动租约时重启/升级 Hub |

协议只承诺同一主版本兼容；`hub.hello`、`browser.status`、`hub.shutdown` 是跨主版本升级所需的稳定引导方法。旧 App 遇到已安装的不兼容新主版本时提示更新自身，绝不降级 Hub。未知方法、参数错误、登录切换冲突和升级冲突分别返回结构化 `METHOD_NOT_FOUND`、`INVALID_PARAMS`、`BROWSER_BUSY`、`UPGRADE_BUSY`。业务 App 应展示消息并保留原错误码，不自行强制关闭共享进程。

`page.register` 参数为 `leaseId` 与 `targetId`。Hub 按租约中的 `appId + pageKey` 管理页面，只记录页面身份、使用次数和生命周期状态，不记录 URL、Cookie 或页面内容。页面释放采用事件驱动的短时保温，不运行后台轮询。未注册页面始终视为用户页面，不得自动关闭。任务边界上的托管页回收（保温到期、超龄/超次淘汰）在锁外执行标签关闭：发起方仍会等待自己那次关闭完成，但其他 `appId + pageKey` 的 acquire/claim/register/release 不会被它阻塞，一个应用关标签不再拖慢另一个应用取页。

`browser.acquire` 的响应包含 `page` 与 `pageClaim`。本租约立即取得 `appId + pageKey` 使用权时，`pageClaim` 为 `{granted:true, position:0}`，命中保温页时 `page` 为 `{targetId, useCount, ageMs}`，否则为 `null`。同一 scope 已被占用时，租约立即按申请顺序进入 FIFO 队列，`pageClaim` 为 `{granted:false, position:n}`；客户端不得创建或驱动标签，应调用 `page.claim` 长轮询，直到返回 `{granted:true, page}`。单次 `waitMs` 最大 25 秒，超时返回当前排位但不丢失队列位置；排队租约释放或过期后自动移出。Node/Python SDK 已封装循环等待和心跳。

`page` 是客户端得知可复用标签的唯一途径 —— 每个任务独立进程的 App 不会记得上一个任务的 `targetId`，另开标签会让 Hub 回收保温页，标签数就不再稳定。它只返回给当前 scope 的唯一页面持有者；`browser.status` 面向所有已认证 App，因此永不包含 `targetId`。`pageClaim` 和 `page.claim` 是向后兼容的新增能力；未升级客户端若在页面繁忙时仍调用 `page.register`，Hub 会保留所有者标签、关闭该客户端新建的未托管重复标签，并返回 `PAGE_KEY_BUSY`。

超过使用次数或存活上限的页面在 `browser.acquire` 的领取边界就地回收并返回 `page: null`，任务不会跑在正要重建的那一页上。托管页达到上限时按「已到期优先、其次最久未用」淘汰所需的最少数量，不清空其他 App 的保温页。守护进程退出前（含升级重启）会关闭自己仍持有的已释放托管页，避免留下无人认领的孤儿标签；若守护进程被强制终止来不及清理，继任者启动时按持久化的 `{chromePid, targetIds}` 清单核对，仅在存活 Chrome 的 PID 与记录一致时关闭孤儿托管页，否则不动任何标签，保持「绝不关闭未注册页面」的不变量。

v1 仅向同一发行方的受信任桌面 App 返回租约期内的回环 CDP 地址。以后接入第三方 App 时，应进一步收敛为 provider/page 级 RPC 权限，不直接开放原始 CDP。这一收敛方向的完整设计（每租约 CDP 代理隔离、要拦截的 CDP 面、2.0.0 迁移方案）见 [`proposals/cdp-lease-proxy.md`](proposals/cdp-lease-proxy.md)——已推迟，未排期，满足其中触发条件再启动。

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
| `page.register` | 把客户端明确拥有的 CDP target 绑定到当前租约 |
| `browser.status` | 读取浏览器模式及活动租约 |
| `auth.openLogin` | 用户主动打开普通可见登录窗口 |
| `hub.shutdown` | 无活动租约时重启/升级 Hub |

协议只承诺同一主版本兼容；`hub.hello`、`browser.status`、`hub.shutdown` 是跨主版本升级所需的稳定引导方法。旧 App 遇到已安装的不兼容新主版本时提示更新自身，绝不降级 Hub。未知方法、参数错误、登录切换冲突和升级冲突分别返回结构化 `METHOD_NOT_FOUND`、`INVALID_PARAMS`、`BROWSER_BUSY`、`UPGRADE_BUSY`。业务 App 应展示消息并保留原错误码，不自行强制关闭共享进程。

`page.register` 参数为 `leaseId` 与 `targetId`。Hub 按租约中的 `appId + pageKey` 管理页面，只记录页面身份、使用次数和生命周期状态，不记录 URL、Cookie 或页面内容。页面释放采用事件驱动的短时保温，不运行后台轮询。未注册页面始终视为用户页面，不得自动关闭。

`browser.acquire` 的响应新增 `page` 字段：命中本租约 `appId + pageKey` 的保温页时为 `{targetId, useCount, ageMs}`，否则为 `null`。这是客户端得知可复用标签的唯一途径 —— 每个任务独立进程的 App 不会记得上一个任务的 `targetId`，另开标签会让 Hub 回收保温页，标签数就不再稳定。`page` 只按 scope 返回给同一 App 自己的页面，且仅在本租约是该页唯一持有者时非空 —— 同一 `pageKey` 存在重叠租约时为 `null`，该客户端仍按原有约定自建页面并得到 `PAGE_KEY_BUSY`。`browser.status` 面向所有已认证 App，因此永不包含 `targetId`。该字段是向后兼容的新增项，旧客户端忽略即可。

超过使用次数或存活上限的页面在 `browser.acquire` 的领取边界就地回收并返回 `page: null`，任务不会跑在正要重建的那一页上。托管页达到上限时按「已到期优先、其次最久未用」淘汰所需的最少数量，不清空其他 App 的保温页。守护进程退出前（含升级重启）会关闭自己仍持有的已释放托管页，避免留下无人认领的孤儿标签。

v1 仅向同一发行方的受信任桌面 App 返回租约期内的回环 CDP 地址。以后接入第三方 App 时，应进一步收敛为 provider/page 级 RPC 权限，不直接开放原始 CDP。

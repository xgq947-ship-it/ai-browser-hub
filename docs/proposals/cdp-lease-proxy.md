# 设计提案：每租约 CDP 代理隔离（方案5）

> **状态：已推迟，未排期。** 本文只是设计蓝图，不代表已决定实现。
>
> **触发条件（满足任一才动手）：**
> 1. 近期要接入**非自家 / 低信任**的桌面 App；
> 2. 已观察到自家 App 之间通过共享浏览器**互相干扰**的实际问题（关错标签、抢标签、导航到别人的标签、跨 App 崩页等）。
>
> 在此之前，v1 的"原始 CDP 只发给同发行方受信任 App"的取舍继续有效（见
> [`protocol-v1.md`](../protocol-v1.md)）。本提案是一次**破坏性协议变更**，上线成本
> 是**所有接入 App 同步发新载荷**，不是一次改动能完成的事——评估触发条件后再启动。
>
> 面向后续实现者（人或 AI）：本文给出足以照此编码的拦截面、数据模型、强制规则、
> 协议与版本影响、灰度方案、测试清单与开放问题。落地前请对照当时的源码复核每个
> `file:line` 引用。

## 1. 背景：今天租约拿到的是"整个浏览器的钥匙"

`browser.acquire` 在租约期内向客户端返回**原始 CDP 回环地址** `browser.cdpEndpoint`
（由 `ChromeManager.inspect` / `ensureBackground` 得到，见 [`../../src/chrome.mjs`](../../src/chrome.mjs)）。
拿到它的客户端在 CDP 层**不受任何强制约束**，可以：

- 附着**任意** target（包括其他 App 的标签、可见登录窗口）；
- 导航到任意站点、在任意页面执行 JS、截图、拦截网络；
- 读写共享 Profile 中**所有站点**的 Cookie / localStorage；
- 创建 / 关闭任意标签。

`lease` / `pageKey` / `page.register` 这套只是**协作式记账**（见
[`../../src/page-registry.mjs`](../../src/page-registry.mjs)）：Hub 记录哪个租约"声称"拥有哪个
`targetId`，但**CDP 层不会阻止**一个租约去碰别的 target。约束完全靠客户端自觉。

## 2. 目标与非目标

**目标**
- 把每个租约在 CDP 层**强制**限制在它自己 `register`（或经代理创建）的 target 上。
- 一个 App 的自动化 bug 无法附着、导航、关闭、崩溃**另一个** App 的标签（故障隔离）。
- 隐藏浏览器级 target 列表，使一个租约看不到、也附不到其他租约的 target。

**非目标（明确不解决）**
- **跨 Provider 的 Cookie / 登录态隔离。** Profile 是共享的（"登录一次"是产品核心卖点）。
  任何 App 把自己**合法的**标签导航到 `gemini.google.com` 就自动带共享 Cookie 登录了。
  target 隔离不改变这种"环境权限"。要真正封死需按 Provider 拆分 Profile——那会推翻
  "登录一次"，属于另一个独立决策，不在本提案内。
- 因此：本提案对"防**恶意**同发行方 App"是**必要但不充分**的；它切实解决的是**故障隔离**
  与**为接入低信任 App 铺路**。写实现时不要把它当成完整安全边界宣传。

## 3. 总体架构

在 Hub 守护进程内新增一个 **CDP 代理层**。`browser.acquire` 不再返回原始
`cdpEndpoint`，而是返回一个**每租约、带令牌的代理地址**，例如：

```
ws://127.0.0.1:<hubProxyPort>/cdp/<leaseId>?token=<perLeaseToken>
```

- 代理与 Hub 同进程、同样只监听 `127.0.0.1`，令牌随租约生成、随释放失效。
- 客户端把这个地址当作普通 CDP endpoint 使用（Playwright/puppeteer `connectOverCDP`
  或裸 WS 均可）。代理在中间**转发合法帧、拒绝越权帧**，再转给真正的 Chrome CDP。
- 代理生命周期绑定租约：租约释放 / 过期 / 浏览器重启（`generation` 变化）时，立即
  断开该租约的所有代理连接，令牌失效。

单端口多路复用（按 `leaseId` 路由）比"每租约一个端口"更省资源，推荐前者。

## 4. 必须拦截的面

### 4.1 HTTP `/json/*`（DevTools 发现端点）
Chrome 暴露 `/json`、`/json/list`、`/json/new`、`/json/close/<id>`、`/json/activate/<id>`、
`/json/version`、`/json/protocol` 等。代理必须：
- `/json` `/json/list`：**过滤**为该租约拥有的 target，去掉其他租约与用户手动页；每条
  记录里的 `webSocketDebuggerUrl` 改写为指向代理的、带该租约令牌的地址。
- `/json/new`：创建 target 后**自动登记**到该租约（等价于 `page.register`）。
- `/json/close/<id>` `/json/activate/<id>`：仅当 `<id>` 属于该租约才放行，否则 404/403。
- `/json/version`：可透传（不含敏感信息），但 `webSocketDebuggerUrl`（浏览器级 WS）
  必须改写为受控地址，见 4.3。

### 4.2 页面级 WebSocket（`/devtools/page/<targetId>`）
若客户端直接连某个 page 的 WS：仅当 `<targetId>` 属于该租约才建立后端连接，否则拒绝。

### 4.3 浏览器级 WebSocket + flat-mode 会话
这是最难、也是隔离的关键。现代客户端走**浏览器级** WS + flat mode：
- `Target.getTargets` / `Target.getTargetInfo`：**过滤**结果为本租约的 target。
- `Target.attachToTarget` / `Target.setAutoAttach`：只允许附着本租约的 target；
  auto-attach 只能自动附着本租约新建的子 target。记录返回的 `sessionId ↔ targetId` 映射。
- `Target.attachToBrowserTarget`：**拒绝**（会绕过 target 级限制拿到浏览器根会话）。
- `Target.createTarget`：放行，但把返回的 `targetId` **自动绑定**到本租约；可选强制
  其落在租约的 `pageKey` scope 内。
- `Target.closeTarget` / `Target.disposeBrowserContext` / `Target.createBrowserContext`：
  仅允许作用于本租约资源；context 类操作默认拒绝（共享 Profile 下无意义且危险）。
- `Browser.*`（`Browser.close`、`Browser.getWindowForTarget`、下载行为等）：默认**拒绝**
  或按白名单放行只读的少数方法。绝不允许 `Browser.close`（会杀掉共享浏览器）。
- **flat-mode 路由**：每个 CDP 消息若带 `sessionId`，代理据 4.3 建立的
  `sessionId → targetId` 映射校验该 session 是否属于本租约；不属于则丢弃并回错误。
  没有 `sessionId` 的浏览器级方法按上面的方法白/黑名单处理。
- 事件方向（Chrome → 客户端）：把不属于本租约 target/session 的事件**过滤掉**
  （否则会泄露其他租约 target 的存在与信息）。

### 4.4 帧透传细节
- 逐帧 JSON 解析 `{id, method, params, sessionId}`；保持 `id` 原样以便匹配响应。
- 二进制帧 / 大帧（如 `Page.captureScreenshot` 返回）需正确转发，注意背压/流控。
- 未识别的新 CDP 方法：默认**拒绝**（fail-closed），比默认放行安全；随 Chrome 演进维护白名单。

## 5. 强制规则（隔离不变量）

1. 一个租约只能"看到"和"驱动"它 `register`/`createTarget`/`/json/new` 得到的 target。
2. 任何跨 target / 跨 session 的附着、导航、关闭一律拒绝并结构化报错。
3. `Browser.close` 及任何会影响共享浏览器全局状态的方法一律拒绝。
4. 发现类接口（`/json`、`Target.getTargets`、事件流）对本租约**只见己方**。
5. fail-closed：未知方法、未知 session、解析失败 → 拒绝，不透传。

## 6. 协议与版本影响（破坏性）

- `browser.cdpEndpoint` 的语义从"原始 CDP"变为"受控代理"。这是**线协议破坏性变更**。
- 需把 `HUB_PROTOCOL_VERSION` 从 `1.0.0` 升到 **`2.0.0`**（见 [`../../src/paths.mjs`](../../src/paths.mjs)）。
- `compatibleProtocol` 只认**大版本**（见 [`../../src/sdk/node.mjs`](../../src/sdk/node.mjs) 的
  `compatibleProtocol`）。因此**所有已打包 1.x 载荷的现网 App 会拒绝连接 2.x Hub**，
  报"当前共享浏览器版本高于此 App 的兼容范围，请先更新 App"。
- 结论：上线 = **所有接入 App 必须同步发到带 2.x 载荷的新版本**。这是启动前必须先
  在产品侧协调好的前置条件，也是把它列为"破坏性、非一次性"的根本原因。

## 7. 灰度 / 迁移方案

破坏性一次切换风险高，推荐分阶段：

1. **阶段 A（非破坏，仍 1.x）**：实现代理，`browser.acquire` 额外返回一个可选字段
   `cdpProxyEndpoint`，同时**保留** `cdpEndpoint`。SDK 优先用代理地址。
   - 注意：此阶段**不构成安全隔离**——只要原始 `cdpEndpoint` 还在，客户端仍可绕开代理。
     阶段 A 的意义仅是让代理在真实流量下跑稳、暴露兼容性问题。
2. **阶段 B（破坏，升 2.0.0）**：确认所有接入 App 都已发到"走代理"的版本后，移除
   `cdpEndpoint`，`HUB_PROTOCOL_VERSION` 升 2.0.0，正式强制隔离。
3. 文档、`app-integration.md` 发布门槛同步更新（新增"验证越权附着被拒"等门槛）。

## 8. 测试清单

- 租约 A 无法 `Target.attachToTarget` 到租约 B 的 targetId（被拒）。
- `Target.getTargets` / `/json/list` 对 A 只返回 A 自己的 target。
- `Target.createTarget` 经代理创建的 target 自动归属发起租约，并计入 `PageRegistry`。
- `Browser.close` / `Target.attachToBrowserTarget` 被拒，共享浏览器不受影响。
- 租约释放后，其代理连接被断开、令牌失效、再用旧地址连接被拒。
- 浏览器重启（`generation` 变化）后旧代理地址失效。
- flat-mode：伪造 / 借用他人 `sessionId` 的消息被丢弃。
- 截图等大二进制帧能完整往返（流控正确）。
- 端到端：Playwright `connectOverCDP(proxyUrl)` 能正常驱动本租约页面。
- 协议：1.x 载荷的客户端连 2.x Hub 得到结构化的"请更新 App"错误（阶段 B）。

## 9. 备选方案（及为何不选）

- **维持现状（原始 CDP）**：零成本，但无强制隔离；仅在"全是自家可信 App"下成立。
  当前默认。
- **按 Provider 拆分 Profile**：能真正隔离 Cookie，但**推翻"登录一次"**核心卖点，不可取。
- **provider/page 级高层 RPC 取代 CDP**（protocol-v1.md:35 提到的方向）：安全面最收敛，
  但要为每类自动化设计并维护一套 RPC，工作量远大于 CDP 代理，灵活性也差。CDP 代理是
  "保留 CDP 灵活性 + 加上 target 级强制"的折中，通常是更实用的第一步。

## 10. 成本与风险

- 代理位于**所有自动化的热路径**：增加延迟、新增故障面、需随 CDP 演进长期维护白名单。
- flat-mode / auto-attach / 二进制帧 / 流控的正确实现有相当复杂度。
- 破坏性协议 + 全体 App 协调发版的组织成本。
- 收益（就当前产品）主要是**故障隔离**；安全收益因共享 Profile 而**部分**。务必据触发
  条件判断投入产出，不要为"看起来更安全"而承担破坏性变更。

## 11. 开放问题

- 单代理端口多路复用 vs 每租约端口：确认前者在权限与排错上无隐患。
- `Target.createTarget` 是否强制落在租约的 `pageKey` scope，还是允许多 target？
- auto-attach 到 iframe / worker / service worker 的边界如何定义（哪些算"本租约资源"）。
- 代理崩溃 / 卡死的兜底：是否需要看门狗、连接级超时与配额。
- 是否需要为可见登录窗口（`openLogin`）单独的策略（登录期无租约，代理不介入）。

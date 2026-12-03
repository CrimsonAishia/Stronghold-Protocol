# Fork 维护与上游同步指南

本文说明本仓库 fork 维护重构的目标、边界、精确接入点、上游同步步骤与验证基线。仓库整体目录索引见 [docs/ARCHITECTURE.md](ARCHITECTURE.md)。

## 1. 基线与回退备份

- **重构起点 commit**：`0f48865c8f6290d145144d625137f002d6bd0fc9`；平台集成重构提交：`62b171e8239e6439677a8f438a8fb5e44010a929`。
- **已集成上游**：2026-12-03 获取的 `upstream/master`，`3af8a386`（v0.4.1）；未合入开发分支 `upstream/dev`。
- **回退前备份**：
  - 备份分支：`backup/pre-fork-refactor-20261203`
  - 备份 stash：`pre-fork-refactor-20261203 before reset to 0f48865`
- **恢复方式**：恢复前先核对上述备份分支、stash 与当前工作区；需要个别旧改动时，按文件摘取，避免覆盖本轮重构。

## 2. 目标与边界

- **重构目标**：将 BakaBox 平台集成生命周期、大厅社交逻辑与部分产品级 UI 配置从上游核心入口文件中拆出，缩小后续合并上游提交时的冲突范围。
- **重构边界**：平台集成改造不单独改变玩法；本次同步接收上游 v0.4.1 的房间、界面与游戏内容更新，战斗结果按上游 golden 验证。
- **后续范围**：PWA 与复制网址尚未配置化，需要在核对各自的上游实现后继续迁移。界面语言选择器已接入产品配置。
- **剩余耦合**：页面仍保留好友按钮及登录检查，[shared/protocol.js](../shared/protocol.js) 与 [server/net.js](../server/net.js) 仍保留平台字段及校验，CDN 与资源管线也仍有接入点。同步上游后仍需检查这些边界。
- **插件使用边界**：现有 `ui` 插件运行在只读 sandbox iframe 中，无法直接承接登录和好友邀请流程，详见 [PLUGINS.md](PLUGINS.md)。

## 3. 精确接入点

### 3.1 客户端平台集成运行时与宿主

- [public/js/integrations/platformRuntime.js](../public/js/integrations/platformRuntime.js) 导出 `createPlatformIntegration`：
  - 构造阶段即注册 `net.on('room.inviteReceived')`、`net.on('room.inviteUpdated')` 事件监听，以及 `store.subscribe` 下的 `setRoomShare(false)` 清理逻辑（离开房间或进入对局时清除分享状态）。
  - 对外暴露 `start()`、`joinFriendRoom(roomShare)` 与 `dispose()`；`start()` 启动 `createBakaboxBridge`、`createSocialService`、`installSessionName` 与 `installPresence`，`dispose()` 统一清理所有订阅与实例。[sessionName.js](../public/js/social/sessionName.js) 的释放函数也会使已排队的 auth ticket 回调失效，避免释放后再次发送身份更新。
- [public/js/integrations/platformHosts.js](../public/js/integrations/platformHosts.js) 导出 `PlatformHosts`，统一挂载 `InviteHost` 与 `FriendsDrawer`。
- [public/js/main.js](../public/js/main.js) 导入 `createPlatformIntegration` 与 `PlatformHosts`：
  - 在 `boot()` 中、`wireNet()` 之前调用 `createPlatformIntegration(...)` 完成邀请监听与 store 清理注册；
  - 在原 bridge 启动位置调用 `platformIntegration.start()`；
  - 在 `App()` 根组件末尾渲染单个 `<PlatformHosts onJoinRoom=${platformIntegration?.joinFriendRoom} />`。

### 3.2 服务端大厅社交委托与网络/协议层

- [server/social/lobbySocial.js](../server/social/lobbySocial.js) 导出：
  - `initializeLobbySocial(lobby, options)`：在 `Lobby` 实例上初始化 `serverId`、`platform`、`requireVerifiedAccount`、`directoryRevision` 与 `invites`。
  - `socialWelcomeInfo(lobby)`：生成合并进 `welcome` 帧的 `serverId` 与 `socialCaps`。
  - `lobbySocialMethods`：包含 `verifyHello`、`requiresPlatformAuth`、`trustsClientAccountId`、`requiresVerifiedAccount`、`canUseMultiplayer`、`bumpDirectory`、`notifyInviteUpdate`、`invalidateRoomInvites`、`onAccountChange`、`setPublic`、`listRooms`、`invite`、`inviteRespond`。
- [server/lobby.js](../server/lobby.js) 在 `Lobby` 构造函数中调用 `initializeLobbySocial(this, options)`（保留 `this` 与 `options` 上的公开字段），在 `welcomeInfo()` 中通过 `Object.assign(info, socialWelcomeInfo(this))` 注入社交字段。上述原方法由显式基类 [LobbySocialSupport](../server/social/lobbySocialSupport.js) 委托给 `lobbySocialMethods`，对外调用接口保持不变。
- [server/net.js](../server/net.js) 保留平台身份字段与校验；[shared/protocol.js](../shared/protocol.js) 合并上游插件参数和 fork 的公开房间、目录、邀请协议。

### 3.3 产品级客户端配置

- [public/js/product/config.js](../public/js/product/config.js) 导出冻结对象 `PRODUCT_CONFIG`：`settingsVoiceLangs: Object.freeze(['cn', 'jp'])` 与 `showLanguageSelector: false`。
- [public/js/ui/settings.js](../public/js/ui/settings.js) 沿用上游分类、搜索式设置页，按配置生成语音选项和界面语言设置项；[public/js/ui/lang.js](../public/js/ui/lang.js) 的 `LangToggle` 也按该配置决定是否显示。
- 隐藏选择器不影响已有语言包、URL 与存储中的语言选择逻辑；语音 sanitizer 和回退逻辑继续沿用原实现。

## 4. 推荐上游同步步骤

1. 从 fork 主分支创建临时 `integration` 分支，显式执行 `git merge upstream/master`。
2. 发生冲突时，优先检查第 3 节列出的接入点（`main.js`、`lobby.js`、`settings.js`），以及好友按钮/登录门禁、[shared/protocol.js](../shared/protocol.js)、[server/net.js](../server/net.js)、CDN 与资源管线接入点。
3. 可选开启 `git rerere` 复用重复冲突的解决记录；复用结果仍需审查并通过功能回归。
4. 集成分支通过检查后，再按仓库流程合回 fork 主分支。本轮在 `integration/upstream-master-20261203` 进行实际合并；未修改 Git 配置。

## 5. 验证与已知基线

完成合并或接入点调整后，按以下顺序执行定向测试、文档测试及全量检查：

```bash
node --test test/fork-upstream-compat.test.js test/lobby-social.test.js test/ui/platform-runtime.test.js test/ui/session-name-lifecycle.test.js test/ui/voice-prefs-023.test.js test/http-limits.test.js test/ui/lang.test.js test/ui/ai-picks-last.test.js
node --test test/docs-consistency.test.js test/docs-paths.test.js
npm run ci
npm run golden
```

**重构提交（同步上游前）的验证记录：**

- **定向测试**：[客户端运行时](../test/ui/platform-runtime.test.js) 9 项、[会话名释放](../test/ui/session-name-lifecycle.test.js) 4 项、[服务端社交](../test/lobby-social.test.js) 7 项与[现有语音偏好](../test/ui/voice-prefs-023.test.js) 4 项全部通过。浏览器可正常加载标题页和设置页，语音选项仍为中文和日文；本地字体与部分美术、音频资源缺失，尚未进行真实 BakaBox 双账号联动验收。
- **已知基线失败**：
  - `check:imports` 在 [server/sim/nodeData.js](../server/sim/nodeData.js#L11-L13) 报告 3 项既有 `sim-node` 违规；默认模式仍返回成功，`--strict` 才返回失败。本轮未新增导入违规。
  - 改造前已存在的测试失败：[test/ui/lobby-hub.test.js](../test/ui/lobby-hub.test.js) 为 17 pass / 8 fail；WebSocket lobby 抽样测试为 7 pass / 16 fail（后者多因旧测试未包含登录流程）。
- **回归结果**：上述两个大厅抽样套件在重构前后的失败名单和数量一致；golden 的 291 个场景全部匹配。本轮未改变登录门禁或 golden 期望。
- **其他检查**：文档检查 32 项、CI 守卫 28 项、启动冒烟、全仓 lint（0 errors）、默认导入检查及类型检查通过。`npm run ci -- --keep-going` 的全量测试在执行超过 10 分钟后仍存在旧大厅套件长时间等待，本轮已停止，不能视为全量通过；日志保存在本地 `.cache/fork-refactor-ci.log`。

## 6. v0.4.1 实际同步评估（2026-12-03）

### 6.1 结论与冲突实测

对相同的上游目标 `3af8a386`，分别以重构前 `0f48865` 和重构后 `62b171e` 执行 `git merge-tree` 预检：两者均有 **14 个冲突文件**。本次接收 425 个上游提交；独立的平台集成与社交模块未直接发生冲突，但入口与界面、协议仍有交叉修改。因此，当前方案提供了清楚的维护边界，尚未达到显著减少冲突文件数或无需适配的程度。

实际冲突为四个 `public/i18n/` 语言包、`public/index.html`、`public/js/main.js`、三个 `screens/{game,lobby,room}.js`、两个 `ui/{lang,settings}.js`、`server/http/config.js`、`server/lobby.js` 与 `shared/protocol.js`。

### 6.2 本次兼容性修正

- 房间创建同时保留 fork 的 `public` 和上游的 `plugins`，包括显式空插件列表；接入上游正式玩法入口时仍先刷新联机登录状态。创建成功后才发送已记住的 AI 最后选择偏好。
- 同时保留 welcome 社交能力和上游 `maxSpectators` 配置；房间目录改为使用共享的 `spectatorSeatLimit`，修复硬编码 2 导致目录与实际 1–8 人观战容量不一致的问题。后者没有文本冲突，需要语义审查才能发现。
- 沿用上游新版分类、搜索式设置页，通过产品配置保留语音选项和隐藏界面语言选择器的 fork 行为；保留资源下载入口、平台宿主与好友按钮。
- 四个语言包合并双方新增词条；修复一次错误去重导致的缺失译文。旧 AI 偏好源码接线测试随 `.then()` 改为 `await` 更新断言，保留原有检查意图。
- 新增 [test/fork-upstream-compat.test.js](../test/fork-upstream-compat.test.js)，覆盖公开房间与插件、登录限制、观战容量、目录来源与实例校验、邀请协议和配置传递。

### 6.3 本次验证与限制

- 第 5 节所列定向测试：`tests 49 / pass 49 / fail 0`；文档测试：`tests 32 / pass 32 / fail 0`。
- 四个语言包严格检查：每包 `2828 used / 2828 translated / 0 missing / 0 errors`。
- `npm run golden`：291 个场景全部匹配，未另行更新 golden。
- `npm run ci -- --only setup,smoke,guards,lint,imports,typecheck --keep-going`：全部步骤通过；lint 为 0 errors，默认导入检查仍报告上述 3 项既有违规。日志在本地 `.cache/upstream-v041-checks.log`。
- 浏览器标题页与新版设置页可运行，语音选项为中文、日本語，界面分类不显示语言选择项。本地字体、美术与音频资源不完整；真实 BakaBox 双账号登录、好友邀请与跨页面联动仍需环境验收。
- 本次未取得全量 CI 通过结果；同步前的旧大厅失败记录不代表已重新验证的 v0.4.1 失败清单。

后续应优先收拢大厅房间动作和身份门禁、协议扩展与产品词条，并使旧大厅测试正确建立登录上下文。每次同步仍需做实际合并和语义回归，不能将“无文本冲突”视为兼容性保证。

## 7. 合并后的接入边界改造（2026-12-03）

### 7.1 已完成的拆分

- [roomRadarController.js](../public/js/integrations/roomRadarController.js) 接管房间目录状态、请求排队、5 秒轮询、可见性刷新、选中房间失效提示与卸载清理；页面通过 `useRoomRadar` 接入。
- [socialLobbyAccess.js](../public/js/integrations/socialLobbyAccess.js) 接管账号对应的公开房间偏好与联机身份门禁；`createJoinKnown` 保留测试房间确认后的第二次身份验证，大厅继续导出 `joinKnown` 供原调用方使用。上游的创建消息构造及 AI 偏好逻辑继续留在页面，避免复制上游动作实现。
- [roomSocialControls.js](../public/js/integrations/roomSocialControls.js) 提供房间公开开关、状态徽标和好友邀请接入；[recentAllianceKeys.js](../public/js/integrations/recentAllianceKeys.js) 保留最多三个最近房间和测试标记。
- [storageAssetDownload.js](../public/js/product/storageAssetDownload.js) 接管 fork 分段下载器的状态、订阅、修复、暂停、继续与重装确认；上游 `StorageSection` 仅插入组件。好友和聊天样式通过 [product.css](../public/js/product/product.css) 单入口加载，其余上游样式顺序保留。
- 四个内置 `public/i18n/<code>.json` 恢复为上游内容；每包 170 条 fork 词条放入 `public/i18n/product/`。运行时顺序为“内置 → 产品补充 → 已安装语言覆盖”；严格检查、模板与覆盖率测试使用相同产品字典。模板维护已有产品包时只写补充文件，不回写内置包。
- [lobbySocialSupport.js](../server/social/lobbySocialSupport.js) 以显式基类提供原有社交接口，保留公开字段和方法。服务端入场检查、房间变化与邀请失效的生命周期调用仍显式保留，未用原型替换或运行时方法拦截。
- [platformProtocol.js](../shared/integrations/platformProtocol.js) 以纯函数组合上游 schema 与平台消息，保留原字段验证及未知额外字段兼容行为；发现上游同名字段或消息时明确失败，要求审查。[options.js](../server/social/options.js) 集中 HTTP 传递的产品选项键。

### 7.2 可量化结果

以下均比较相同的 `upstream/master`（`3af8a386`）；“差异行数”为 `git diff --numstat` 的增加与删除之和，不是未来冲突数。

| 原冲突位置 | 改造前差异 | 改造后差异 |
|---|---:|---:|
| 四个内置语言包合计 | 696 | 0 |
| `screens/lobby.js` | 269 | 148 |
| `screens/room.js` | 85 | 56 |
| `ui/settings.js` | 40 | 15 |
| `server/lobby.js` | 171 | 115 |
| `shared/protocol.js` | 33 | 6 |
| 其余五个文件合计 | 55 | 56 |
| **原 14 文件合计** | **1349** | **396** |

差异量减少约 **71%**，四个内置语言包不再包含 fork 差异。新增实现集中于产品和集成目录，后续修改这些功能应优先改独立模块。

另对已经获取的 `upstream/dev`（`2e572d7ec1f37e70cfa862904da7c595a17ddbf5`）作 `git merge-tree --write-tree --name-only --no-messages` 预演：改造前合并提交 `57615a08` 有 `public/js/main.js` 和 `public/js/screens/lobby.js` 两个冲突文件；最终候选树无冲突。预演曾定位到一处多余空行及最近房间处理紧贴弹窗入口，分别删除与组件化后再次验证通过。开发分支没有合入本项目，此结果只覆盖该目标快照。

### 7.3 验证和剩余边界

- 定向行为和语言包测试 80 项、文档测试 32 项合计 `tests 112 / pass 112 / fail 0`；另有 6 项最新打包/静态抽查通过。新增覆盖包括雷达并发/可见性/清理、TEST_CONFIRM 二次登录、公开开关、协议扩展组合、产品译文、严格占位符检查及模板不回写内置包。
- 对重构前后的 78 类 C2S 消息逐字段执行 6191 次差分校验：字段集合、可选字段、验证结果以及 S2C 类型集合一致。
- 四包严格翻译检查仍为每包 2828 条、零缺失、零错误；291 个 golden 场景全部匹配。
- CI 子集的 setup、smoke、guards、默认 imports 通过；最终 lint（0 errors）与 typecheck 通过。全量 CI 未取得通过结果。
- 客户端静态与打包检查合计 `tests 903 / pass 902 / fail 1`；`inviteLink is not a function` 已在改造前 `57615a08` 的独立检出中复现。全局 `test/i18n.test.js` 的未包装资源/在线状态文案失败也在同一基线复现；本轮未关闭这些断言。
- 浏览器验证英文产品词条、设置资源入口、重装取消、好友/聊天 CSS 加载和最近房间列表。本地字体、美术和音频仍不完整，真实 BakaBox 双账号联动仍需单独验收。

`main.js` 的生命周期、页面组件插入位置与服务端的身份/房间生命周期仍是必要接入点。本次实现减少了维护面积，并让一个具体的后续合并样本自动通过；不能保证所有未来提交均无冲突或无行为变化。

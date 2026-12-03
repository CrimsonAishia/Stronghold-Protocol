# 素材分包准备与 Gitee Release 发布说明

本文档说明本项目 fork 的素材分包构建、Gitee Release 发布流程、服务端清单缓存以及客户端同版本增量更新机制。

工具依赖 Python、`requests`、`Pillow`，以及项目现有的 Node.js 环境（用于计算清单哈希）。

## 1. 相关脚本与模块

- [tools/prepare-release-assets.py](../tools/prepare-release-assets.py)：从完整发布 ZIP 解压 `public/assets/`、`public/fonts/` 及清单，裁剪非中日语音并无损优化 PNG。
- [tools/asset-split-pack.py](../tools/asset-split-pack.py)：按单包 95 MB 上限切分分包，生成 `manifest.json`，并在 `part.url` 与 `metadata.url` 上附加 `?sha256=<sha256>` 查询参数防止旧缓存命中。
- [tools/publish-assets.py](../tools/publish-assets.py)：校验本地分包与清单、ZIP 内文件与清单引用、必需 metadata 和总上传大小上限，并（在显式传入 `--publish` 时）清理 Gitee 旧素材 Release 后发布目标 Release。
- [server/http/assetDistribution.js](../server/http/assetDistribution.js)：服务端同源代理 `/api/asset-part/manifest` 与 `/api/asset-part/stream`。
- [public/js/assetPartDownload.js](../public/js/assetPartDownload.js)：客户端分包下载、SHA-256 校验、断点续传及同版本后台自动修复。

## 2. 发布脚本使用方式

### 2.1 默认仅准备与校验（安全默认）

直接运行 `tools/publish-assets.py`（未加 `--publish`）或传入 `--dry-run` 时，**不会读取 token、不会连接网络、也不会删除或上传任何远程 Release**，仅执行本地构建/校验并输出上传计划：

校验结束后会打印可复制的后续发布命令，直接使用已生成的 `parts` 目录，无需重新打包；命令保留原有的目标分支和容量上限。Windows 输出适用于 PowerShell。

```bash
# 从完整发布 ZIP 构建分包并展示本地计划（不连网、不读 token）
python tools/publish-assets.py --source 资源/Stronghold-Protocol-v0.4.1.zip

# 对已有分包目录做本地校验并展示计划
python tools/publish-assets.py <parts-dir> --tag assets-v0.4.1 --dry-run
```

### 2.2 显式执行真实发布（`--publish`）

仅从环境变量 `GITEE_TOKEN` 或 `GITEE_ACCESS_TOKEN` 读取凭据（不读取其他项目脚本或配置文件），必须显式指定 `--publish` 才会执行远程发布：

```bash
python tools/publish-assets.py --source 资源/Stronghold-Protocol-v0.4.1.zip --publish
# 或发布已准备好的目录：
python tools/publish-assets.py <parts-dir> --tag assets-v0.4.1 --publish
```

常用参数：

- `--tag assets-v<version>`：目标 Release 标签，**仅允许 `assets-v` 后跟规范版本号**（例如 `assets-v0.4.1`、`assets-v0.4.1-rc.1`），**且必须等于 `assets-v` 加上 `manifest.json` 中的 `version`**；缺失 `manifest.version`、版本不一致或非素材标签均会在任何远程请求之前被拒绝。
- `--max-total-bytes`：本次发布的总上传字节上限（包含所有分包、metadata 与 `manifest.json`），默认 `1000000000` 字节（1 GB）。
- `--dry-run`：强制只做本地准备与计划展示，优先级高于 `--publish`。

## 3. 空间限制、删除策略与下载空窗期

1. **单素材 Release 清理与空窗期**：由于 Gitee 仓库附件总空间有限，显式 `--publish` 在本地校验和总大小上限检查通过后，会分页收集仓库中的全部 Releases，仅对符合 `assets-v<规范版本>` 的旧素材 Release 执行删除（保留程序 Release 与全部 git tags），按「删旧 → 创建目标 Release → 上传分包与 metadata → 最后上传 `manifest.json`」顺序执行。**删除旧素材 Release 到新 `manifest.json` 上传完成之间存在下载空窗期**；服务端与客户端在此期间会继续保留/回退已有完整安装或匹配版本的缓存清单。
2. **旧程序版本兼容性**：删除旧素材 Release 后，对应旧程序版本（`assets-v<旧版本>`）将**无法再从远端新装素材**，未安装该旧版本素材的客户端需先升级至当前程序版本。已完整安装旧素材的本地客户端仍可继续运行。
3. **1 GB 上限说明**：默认 `--max-total-bytes`（`1000000000` 字节）仅约束**本次发布要上传的文件总大小**，并不能保证 Gitee 仓库中其他非素材 Release、源码或历史附件占用的空间不超限；若仓库剩余空间不足，仍需人工检查非素材 Release 附件。
4. **失败续传与重跑**：
   - 若传入 `--source` 并指定非空 `--work-dir`，脚本会直接拒绝执行（要求工作目录为空）。因此若发布在上传中途中断，应使用已生成的 `<work-dir>/parts` 目录配合 `--tag assets-v<version> --publish` 直接重跑（不要对非空 `--work-dir` 重复执行 `--source` 构建）；发布器会校验目标 Release 中已上传附件的 SHA-256，匹配的分包将直接跳过实现断点续传；若发现同名但内容不同的附件或意外残留文件，则会先删除整个目标 Release 再重新发布。
   - 若目标 Release 已存在且所有分包、metadata 与 `manifest.json` 完全一致，发布器会清除其余旧素材 Release 并跳过重复上传。
   - 任何列举分页或删除旧 Release 失败都会立即终止，绝不会继续创建或上传。

### 发布前完整性检查

默认预检、`--dry-run` 和正式 `publish()` 都会在任何远程请求之前执行相同校验：
分包与 metadata 的大小、SHA-256、ZIP 结构及安全路径、跨包重复文件，以及三份素材清单中
引用文件的存在性和非空大小（包括省略 textures 时的默认 Spine PNG）。

`assets.json` 必须列在 metadata 中；包内有本地美术时必须带 `local-assets.json`，
有 `public/assets/local/fx/` 时必须带 `local-fx.json`，对应分组不能是空清单。
旧的手工分包目录缺少这些清单会被拒绝；使用 `--source` 流程会自动生成所需附件。
校验失败不会列举、删除或上传远程 Release；已有的总空间上限、断点续传与 manifest 最后上传规则保留。

回归测试（Windows 使用 UTF-8 模式，避免终端编码影响日志）：

```bash
python -X utf8 test/asset-release-integrity.test.py
python -X utf8 test/publish-assets.test.py
python -X utf8 test/prepare-release-assets.test.py
python -X utf8 test/asset-split-pack.test.py
```

这些检查保证清单与包内容一致；运行时的 CDN 地址处理仍由程序回归测试验证，发布素材不能替代程序升级。

## 4. CDN 部署与素材清单

分包 ZIP 保存 `public/assets/` 和 `public/fonts/` 的文件；三份素材清单作为独立附件发布，并列在
`manifest.json.metadata` 中。客户端下载分包后把素材写入浏览器缓存，不会把文件解压到服务器。
CDN 回源读取的是服务器能提供的文件，也不会自动安装发布包。

启用 `SP_ASSET_CDN` 的服务，如果缺少 `data/local-assets.json` 或 `data/local-fx.json`，
会从当前 `APP_VERSION` 的素材发布读取对应 metadata，校验文件大小和 SHA-256 后提供给页面。
本地清单优先；远端清单仅补缺失的可选美术清单，不替换游戏数据。已校验内容在内存中复用，
同版本 metadata 的 SHA 变化时重新读取；上游暂时不可用时保留已有有效清单。

官方主题地址允许同源及配置的 CDN 域名，仍限制在对应的 `/assets/local/<group>/` 下。
官方主题选择后仍保留 CDN 模型地址，不会误按导入包的相对文件名查找。音效参数匹配先将配置的 CDN 地址还原为素材路径；从另一音效推导备用文件时去掉原文件的哈希，保留 CDN 域名。

浏览器已安装的分包可由 Service Worker 提供素材；仅接入清单不会让 CDN 获得服务器磁盘上不存在的文件。
需要 CDN 直接分发这些文件时，仍须在回源服务安装对应素材目录。

## 5. 服务端与客户端同版本更新行为

- **服务端缓存（`server/http/assetDistribution.js`）**：冷启动不信任磁盘 `data/asset-manifest.json` 的 `mtime`，总是请求远端 `assets-v${APP_VERSION}/manifest.json`（请求与响应均带 `Cache-Control: no-store`），采用短 TTL（默认 30 秒）、并发请求合并、超时控制与原子写盘。远端暂时不可用或返回版本不匹配清单时，不覆盖有效内存，若有匹配当前 `APP_VERSION` 的上次有效清单则返回并标记 `stale: true`（响应头 `X-Asset-Manifest-Stale: 1`）。`/api/asset-part/stream` 仅对带内容哈希（`?sha256=...` 或 `/~<16hex>/`）的 URL 返回 `immutable`，其余必须 `no-store`。
- **客户端下载与后台自动修复（`public/js/assetPartDownload.js`）**：
  - 读取发布清单使用 `cache: 'no-store'`；`downloadStream` 按清单中的 `part.sha256` 写入 URL 查询参数，并覆盖旧的不同 SHA 参数，避免命中旧包缓存（没有有效哈希时使用 `no-store`）。
  - **并发下载、磁盘暂存与串行导入调度**：网络下载并发（默认 `2`，低内存设备 `1`）与串行 ZIP 导入解耦。下载并校验 SHA-256 后优先写入 `sp-asset-parts-download-<version>` Cache Storage 暂存并立即释放 JS 堆内存引用及下载字节预算，使后续分包在慢速解压/清单校验期间可继续完成网络下载（包括开启 `lowMemory` 且暂存可用时的下载/导入重叠）。导入任务串行从暂存读取并限制内存驻留；`maxStagedBytes` 参数兼容并明确语义为**内存驻留 ZIP 字节预算**（含活跃下载、未暂存队列与当前导入，默认 `2 * maxPartBytes`）。若无 Cache Storage，初始化仍按设备内存并发上限（常规 `2`、低内存 `1`）运行并回退到有界内存队列；若运行期暂存写入触发配额限制，则自动降级为单并发与有界内存队列，不死锁、不无限堆积。恢复下载时会重新校验暂存分包大小与 SHA-256，损坏项会被自动清理并重下。
  - **分阶段进度反馈（`public/js/ui/assetPartDownload.js`、`public/js/product/storageAssetDownload.js`）**：区分网络下载（100% 仅代表网络接收完成）、`reading_zip`（读取目录）、`extracting`（解压写入 release cache）、`manifest_prepare`（读取清单与建表）、`manifest`（清单 SHA-16 校验与写入 imported cache，展示 `done / total`）、`saving_cache`（写入导入索引）、`committing`（提交分包记录与清理暂存）及最终启用 Service Worker / 写入安装凭据阶段；分包导入百分比仅在安装记录持久化成功后才达到 100%。
  - 首次未安装用户执行 `check()` 不会触发自动下载。
  - 已安装用户在 `check()`（含旧安装迁移路径）后台核对远端 `partsIdentity` 发现同版本更新时，默认（`autoUpdate: true`）自动调用 `start()` 仅下载发生变化的分包并复用未变化分包；更新使用独立挂起记录，全部新分包导入校验成功后才切换安装记录与凭据，后台网络或发布空窗失败时完整保留原安装并保持 `ready: true`。
  - 后台校验若收到服务端标记 `stale: true` 的回退清单（即使其分包 SHA 与当前安装不同），或遇到暂时的 404 / 离线错误，**不会触发自动下载、不会自动降级、也不会清除本地凭据与 `ready` 状态**，继续保留原有完整安装。

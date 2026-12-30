# HTTP API

服务端以 REST 暴露仓库。所有业务路径挂在 `/api` 下。本文列出方法、路径、用途和字段概要。M2 已在服务端实现仓库管理接口，M3 已接通刮削接口。

相关文档：[数据模型](02-data-model.md)、[刮削](04-scraping.md)、[网盘](05-cloud-storage.md)。

## 共通约定

- 前缀：`/api`。版本暂不另加路径段；有不兼容变更时再引入 `/api/v2`。
- 认证：除 `POST /api/auth/login`、`GET /api/health` 和带有效签名的 ROM 直链外，请求头携带 `Authorization: Bearer <token>`。
- 文件大小：JSON 中的 `size` 为字节数，使用数字表示。
- 重复登记：重复上传 ROM 会新建记录并返回 `201`；重复的网盘链接和下载登记返回已有记录，状态为 `200`。这些响应都带 `deduplicated: true`。
- 主键：字符串。具体生成方式在 M1 选定后全库统一。
- 时间：ISO 8601，UTC。
- 字段名：camelCase。
- 成功删除：`204`，无响应体。
- 创建：`201`，响应体为创建后的资源。
- 分页与错误体的形状见 [协作约定](08-conventions.md)。列表接口都接受 `page`、`pageSize`，并在需要时接受 `q`。

下面「响应」只写资源字段，分页接口外面还有 `data` 与 `meta`。

## platforms

初始平台数据来自种子，操作者也可以通过接口管理平台。

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/platforms` | 平台列表 | 可选 `q`、`code`、`manufacturer` | `id`、`code`、`name`、`manufacturer` |
| GET | `/api/platforms/:id` | 平台详情 | — | 同上 |
| POST | `/api/platforms` | 创建平台 | `code`、`name`，可选 `manufacturer` | Platform |
| PATCH | `/api/platforms/:id` | 更新平台 | 上列字段的子集 | Platform |
| DELETE | `/api/platforms/:id` | 删除平台 | — | 仍有游戏或 ROM 时 `409`，错误码 `PLATFORM_IN_USE` |

未知 id 返回 `404`，错误码 `PLATFORM_NOT_FOUND`。重复的 `code` 返回 `409`，错误码 `PLATFORM_CODE_EXISTS`。

## games

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/games` | 分页检索 | `q`、`platformId`、`releaseYear`、`developer`、`publisher`、`region`、`variantType`、`preferredRegion`、`sort`、`groupBy`、`page`、`pageSize` | `id`、`title`、`platformId`、`releaseYear`、`coverMediaId`、`releaseCount` |
| POST | `/api/games` | 创建游戏 | `title`、`platformId`，可选 `sortTitle`、`description`、`developer`、`publisher`、`releaseYear` | Game |
| GET | `/api/games/:id` | 游戏详情 | — | Game 字段，加 `releases` 摘要：`id`、`title`、`region`、`variantType`、`romCount` |
| PATCH | `/api/games/:id` | 更新游戏 | 上列字段的子集 | Game。被改字段记入 `userEditedFields` |
| DELETE | `/api/games/:id` | 删除游戏 | 可选查询参数 `cascade`、`deleteRoms` | 未指定 `cascade=true` 且仍有 Release 时 `409`，错误码 `GAME_HAS_RELEASES` |

`coverMediaId` 由服务端按封面回退规则算好，方便列表不必自己拼媒体。详情里的完整媒体仍走 media 接口。列表的 `region` 和 `variantType` 按游戏下的发行筛选；`preferredRegion` 只影响封面选择，默认 `cn`。

`sort` 可取 `title-asc`（默认）、`title-desc`、`year-desc`、`year-asc`、`created-desc`、`created-asc`、`updated-desc`。年份为空的游戏排在最后。`groupBy=platform` 先按平台 code 排序，再按 `sort` 排序，分页在此顺序上进行。

游戏下已有关联 ROM 时，更改游戏平台若会造成平台不一致，返回 `422`，错误码 `PLATFORM_MISMATCH`。删除游戏会同时删除它名下的媒体。`cascade=true` 会在同一事务内删除该游戏的全部发行及其媒体、整包链接。再加 `deleteRoms=true` 时，一并删除这些发行关联、且不再被其他游戏引用的 ROM，存储按引用计数清理。`deleteRoms=true` 必须与 `cascade=true` 同时使用。

## releases

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/releases` | 全库发行列表 | 可选 `q`、`gameId`、`platformId`、`region`、`variantType` | Release 摘要与 `romCount` |
| GET | `/api/games/:gameId/releases` | 某游戏的发行 | 可选 `q`、`region`、`variantType` | Release 摘要与 `romCount` |
| POST | `/api/games/:gameId/releases` | 创建发行 | `title`、`region`、`variantType`，可选 `baseReleaseId`、`language`、`revision` | Release |
| GET | `/api/releases/:id` | 发行详情 | — | Release，加关联 Rom 的 `id`、`fileName`、`fileNames`、`size`、`md5`、`sha1`、`discNumber`、`hasFile`，以及整包链接数量 |
| PATCH | `/api/releases/:id` | 更新发行 | 字段子集 | Release。改动记入 `userEditedFields` |
| DELETE | `/api/releases/:id` | 删除发行 | — | 删除关联与整包链接，不删除 Rom 文件 |
| POST | `/api/releases/:id/roms/:romId` | 关联 ROM | 可选 `discNumber`、`sortOrder`、`mergeDuplicates` | 关联：`releaseId`、`romId`、`discNumber`、`sortOrder` |
| DELETE | `/api/releases/:id/roms/:romId` | 解除关联 | — | 不删除 Rom |

创建和更新时校验：`region`、`variantType` 在词表内；`baseReleaseId` 属于同一 Game、不是自己、且不会成环。平台不一致的 Rom 返回 `422`，错误码 `PLATFORM_MISMATCH`。

发行详情中的整包链接数量字段为 `cloudLinkCount`。删除仍被其他发行用作底本的发行时返回 `409`，错误码 `RELEASE_HAS_VARIANTS`。重复关联同一个 ROM 返回 `409`，错误码 `RELEASE_ROM_EXISTS`。`mergeDuplicates=true` 会在关联后删除同平台、共用同一存储文件且没有关联发行、媒体和网盘链接的重复记录。删除发行也会删除它名下的媒体。

## roms

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/roms` | 分页检索 | `q`、`platformId`、`sha1`、`crc32`、`gameId`、`releaseId`、`unattached`、`page`、`pageSize` | `id`、`platformId`、`fileName`、`fileNames`、`hasFile`、`size`、`md5`、`sha1`、`crc32` |
| GET | `/api/roms/unattached-groups` | 按组分页检索未关联 ROM | `q`、`page`、`pageSize` | 每组 `key` 和 `roms`，`roms` 中每项字段同 `GET /api/roms` |
| POST | `/api/roms` | 上传并登记 | `multipart`：`file`、`platformId`，可选 `fileName`、`notes` | Rom，含 `crc32`、`md5`、`sha1`、`storageKey` |
| POST | `/api/roms/external` | 登记外部 ROM | `platformId`、`fileName`、`provider`、`url`，可选 `password`、`note`、`notes`、`size`、`crc32`、`md5`、`sha1` | Rom，并带上新建的单文件 CloudLink |
| POST | `/api/roms/import-scan` | 创建按扫描目录导入 ROM 的后台任务 | `platformId`、`extensions` | `202`，扫描任务 |
| GET | `/api/roms/import-scan/jobs` | 最近的扫描任务，新的在前 | `page`、`pageSize` | 扫描任务列表 |
| GET | `/api/roms/import-scan/jobs/:jobId` | 扫描任务的进度和结果 | — | 扫描任务 |
| GET | `/api/roms/import-scan/jobs/:jobId/unattached-roms` | 该任务新建且仍未关联的 ROM | — | `{ data }`，每项 `id`、`fileName`，不分页 |
| POST | `/api/roms/import-scan/jobs/:jobId/cancel` | 取消扫描任务 | 无 | 扫描任务 |
| POST | `/api/roms/scan` | 检查缺失文件 | 无 | `scanned`、`missing`。`missing` 列出仓库文件或扫描路径都已找不到的 ROM |
| GET | `/api/roms/:id` | ROM 详情 | — | Rom 字段，加所属 Release 摘要、单文件 CloudLink |
| PATCH | `/api/roms/:id` | 改显示名或备注 | `fileName`、`notes` | Rom。不接受客户端改校验和 |
| DELETE | `/api/roms/:id` | 删除记录 | — | 仓库副本按引用计数决定是否删除字节。扫描得到的记录不删除用户原文件 |
| POST | `/api/roms/:id/file-names` | 添加文件名 | `fileName` | `fileNames`。追加到仓库根目录 `roms.json` 中该 MD5 的 `fileNames`；已存在时返回 `409`，错误码 `ROM_FILE_NAME_EXISTS` |
| DELETE | `/api/roms/:id/file-names` | 删除单个文件名 | 查询参数 `fileName` | 从 `roms.json` 对应条目的 `fileNames` 移除；正在使用该名称的记录改用其余名称之一。最后一个文件名返回 `409`，错误码 `ROM_LAST_FILE_NAME` |
| GET | `/api/roms/:id/content` | 下载文件 | — | 文件流。头里带 `Content-Length`、`X-Checksum-Crc32`、`X-Checksum-Md5`、`X-Checksum-Sha1` |

| GET | `/api/roms/:id/checksums` | 读取校验信息 | — | `id`、`fileName`、`size`、`crc32`、`md5`、`sha1` |
| GET | `/api/roms/:id/download-url` | 生成临时直链 | — | `url`、`contentPath`、`expiresAt`、`fileName`、`size`、`crc32`、`md5`、`sha1` |

`hasFile` 在仓库文件仍存在，或 `rom-paths.json` 中至少有一条仍存在的路径时为 true。`fileNames` 列出该 ROM 当前的文件名以及 `roms.json` 中记录过的其他文件名。只要记录有 MD5，就从 `roms.json` 读取这些名称，不要求有 `storageKey`。`unattached=true` 只返回没有关联任何发行的 ROM，不能与 `gameId` 或 `releaseId` 同时使用。删除 ROM 时，共用同一存储文件且没有关联发行、媒体和网盘链接的重复记录会一并删除；级联删除游戏并删除 ROM 时同样如此。扫描得到、没有 `storageKey` 的 Rom 只删除记录和路径索引，不删除用户原文件。

`GET /api/roms/unattached-groups` 把同平台、SHA-1 相同的未关联 ROM 归为一组，没有 SHA-1 的记录各自一组。组内和组间都按文件名排序，`page`、`pageSize` 和 `meta.total` 按组计算，只检查当前页记录的 `hasFile`。`q` 匹配组内任一记录的 `fileName` 或 `roms.json` 中的别名，忽略大小写，匹配时返回整组。

`POST /api/roms` 仍把文件复制进仓库。相同 MD5 再次上传时复用字节，响应仍是调用者这次登记的 Rom 记录，并带 `deduplicated: true`，便于界面说明没有存两份文件。MD5 相同但 SHA-1 不同时返回 `409`，错误码 `STORAGE_MD5_CONFLICT`。桌面端不再提供上传入口。

`POST /api/roms/external` 不接收文件。它新建一条没有 `storageKey` 的 Rom，并在同一事务里写入一条单文件网盘链接。登记时若还没有仍存在的本地路径，`hasFile` 为 false。`size` 省略时记为 `0`。`provider`、`url` 和提取码规则与 cloud-links 相同。这条记录随后可以像其他 ROM 一样关联到发行。

`POST /api/roms/import-scan` 使用设置里已保存的 `romScanDirs`，按请求中的 `platformId` 递归扫描。普通文件直接计算校验和；zip 解到仓库临时目录后对包内文件计算 MD5，嵌套 zip 再解一层。zip 内文件名用包内文件名。每个 MD5 把仍存在的绝对路径写入 `rom-paths.json`，并按 MD5 更新 `roms.json`：目录中没有该 MD5 时追加 `crc32`、`md5`、`sha1`、`size`、`fileNames`；已有该 MD5 但文件名未记录时并入 `fileNames`。该平台已有相同 MD5 的 Rom 时只补路径和文件名；没有则新建一条 `storageKey` 为空的未关联 Rom。重复扫描不重复建记录。MD5 相同但 SHA-1 或大小不同的文件进入 `skipped`。损坏的 zip、rar、7z 进入 `failed`，不中断整次扫描。`skipped` 与 `failed` 的每一项包含路径和原因。扫描结束后删除临时解压文件，用户目录里的文件保持原样。`scanned` 是检查过的文件数，`created` 是新建 Rom 数，`fileNamesAdded` 是补记文件名的次数。未配置扫描目录时返回 `422`。未知平台返回 `404`，错误码 `PLATFORM_NOT_FOUND`。

`extensions` 是必填的扩展名数组，包含 1 到 50 项，例如 `[".nes", ".fds"]`。开头的点可以省略，比较时忽略大小写。只有扩展名匹配的文件才会导入，普通文件和 zip 内的文件都按这条规则判断。zip 本身总会打开检查，rar 和 7z 仍进入 `failed`，因此 `.zip`、`.rar`、`.7z` 不能写进 `extensions`。扩展名缺失、无效或属于压缩包时返回 `400`，错误码 `VALIDATION_FAILED`。`filtered` 是因扩展名不匹配而忽略的文件数，zip 内的文件逐个计数；这些文件不计算校验和，也不列入 `skipped`。

`POST /api/roms/import-scan` 校验通过后创建后台任务，立即以 `202` 返回任务，不等待扫描结束。任务使用创建时已保存的扫描目录。同一时间只执行一个扫描任务，已有任务在执行时返回 `409`，错误码 `ROM_SCAN_JOB_ACTIVE`，`details.jobId` 是正在执行的任务。

扫描任务包含 `id`、`status`、`phase`、`platformId`、`platformName`、`extensions`、`progress`、`counts`、`result`、`createdRomIds`、`error`、`startedAt` 和 `finishedAt`。`status` 取 `running`、`cancelling`、`completed`、`cancelled`、`failed`。`phase` 取 `discovering`（遍历目录）、`importing`（导入文件）、`finalizing`（整理路径索引）。`progress` 包含 `done`、`total`、`currentPath`、`currentBytes` 和 `currentTotalBytes`：`done` 与 `total` 只统计扩展名匹配的普通文件和压缩包，一个压缩包算一个文件；遍历目录期间 `total` 是目前已找到的数量；两个字节字段表示当前文件的读取进度，无法计量时为 `0`。`counts` 实时给出各项计数，其中 `skipped` 和 `failed` 是数量。`result` 在任务结束后给出，包含上文的 `scanned`、`created`、`fileNamesAdded`、`filtered`、`skipped`、`failed`；`createdRomIds` 同时列出本次新建的 Rom。执行中 `result` 为 `null`，`createdRomIds` 为空。整次扫描中断时 `status` 为 `failed`，原因写在 `error`。

`POST /api/roms/import-scan/jobs/:jobId/cancel` 请求取消，任务先进入 `cancelling`，停下后变为 `cancelled`。取消或中途失败时，已经导入的 ROM 及其路径保留，`result` 给出已完成的部分。任务已经结束时，取消请求原样返回该任务。服务端在内存中保留最近 10 个扫描任务，重启后清空。未知任务返回 `404`，错误码 `ROM_SCAN_JOB_NOT_FOUND`。

`POST /api/roms/scan` 检查缺失文件。带 `storageKey` 的 Rom 对照仓库里的文件。没有 `storageKey`、但 `rom-paths.json` 里记过路径的 Rom，在全部路径都找不到时也列入 `missing`。只有网盘链接、从未写入路径索引的外部 ROM 不进入这次检查。`scanned` 是检查过的记录数。`missing` 中每项包含 `id`、`platformId`、`platformName`、`fileName`、`fileNames`、`size`、`md5`、`sha1`、`crc32`、`storageKey`，以及所属发行摘要：`id`、`gameId`、`gameTitle`、`title`、`region`、`variantType`。没有存储键时 `storageKey` 为空。检查只报告结果，不自动删除记录。操作者确认后，仍用 `DELETE /api/roms/:id` 删除所选记录。

增删文件名按 MD5 改 `roms.json`，扫描得到、没有仓库副本的 Rom 也可以操作。`GET /api/roms/:id/content` 与 `GET /api/roms/:id/download-url` 的取字节规则相同：有仓库 `storageKey` 且文件仍在时读仓库；否则从 `rom-paths.json` 取第一条仍存在的路径。路径是 zip 时，按记录的包内文件名解压后输出。仓库文件和扫描路径都读不到时返回 `404`，错误码 `FILE_NOT_FOUND`。

### ROM 下载与断点续传

`GET /api/roms/:id/content` 返回 `Accept-Ranges: bytes` 和以 SHA-1 生成的 `ETag`。`HEAD` 请求返回相同的文件头，不返回文件内容。

- 不带 `Range` 时返回 `200` 和完整文件。
- 支持 `bytes=start-end`、`bytes=start-` 和 `bytes=-suffix`，返回 `206` 与 `Content-Range`。分段响应中的校验和仍是完整文件的校验和。
- 范围无法满足时返回 `416`，错误码 `RANGE_NOT_SATISFIABLE`，并带 `Content-Range: bytes */size`。
- 多段范围会被忽略，服务端返回完整文件。
- 请求带 `If-Range` 且与当前 `ETag` 不一致时，返回完整文件。
- 临时直链默认 15 分钟有效，由 `DOWNLOAD_URL_TTL_SECONDS` 控制。直链只能下载对应的 ROM，注销生成它的登录会话后失效。
- 数据库记录存在，但仓库文件和扫描路径都读不到时返回 `404`，错误码 `FILE_NOT_FOUND`。

## media

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/media` | 按主人查询 | `ownerType`、`ownerId`，可选 `q`、`mediaType`、`region`、`source`、`status` | MediaAsset 列表 |
| POST | `/api/media` | 手工上传 | `multipart`：`file`、`ownerType`、`ownerId`、`mediaType`，可选 `region` | MediaAsset，`source = upload` |
| GET | `/api/media/:id` | 媒体详情 | — | MediaAsset |
| PATCH | `/api/media/:id` | 更新媒体 | JSON：`mediaType`、`region`、`ownerType`、`ownerId` 的子集；或 `multipart` 加 `file` 替换文件 | MediaAsset |
| GET | `/api/media/:id/content` | 读取字节 | — | 文件流，支持 `Range` |
| DELETE | `/api/media/:id` | 删除媒体 | — | 没有其他媒体引用时删除存储字节 |

`ownerType` 为 `game`、`release` 或 `rom`。三个归属在服务端写成恰有一个非空。刮削产生的媒体不走 POST，由 worker 直接写入，以免接口绕过比对键。

列表缺少 `ownerType` 或 `ownerId` 时返回 `400`，错误码 `MEDIA_OWNER_REQUIRED`。

更改媒体归属时必须同时提供 `ownerType` 和 `ownerId`。同一主人下媒体类型、地区和来源都相同的记录返回 `409`，错误码 `MEDIA_EXISTS`。媒体与 ROM 使用分开的存储键空间；相同媒体字节会复用。

## cloud-links

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/cloud-links` | 全库链接列表 | 可选 `q`、`provider`、`isPrimary`、`ownerType`、`ownerId`、`ownerIds` | CloudLink 列表 |
| POST | `/api/cloud-links` | 新增链接 | `ownerType`（`rom` 或 `release`）、`ownerId`、`provider`、`url`，可选 `password`、`isPrimary`、`note` | CloudLink |
| GET | `/api/cloud-links/:id` | 链接详情 | — | CloudLink |
| GET | `/api/roms/:romId/cloud-links` | 单文件链接 | 可选 `q`、`provider`、`isPrimary` | CloudLink 列表 |
| POST | `/api/roms/:romId/cloud-links` | 新增单文件链接 | `provider`、`url`，可选 `password`、`isPrimary`、`note` | CloudLink |
| GET | `/api/releases/:releaseId/cloud-links` | 整包链接 | 可选 `q`、`provider`、`isPrimary` | CloudLink 列表 |
| POST | `/api/releases/:releaseId/cloud-links` | 新增整包链接 | 同上 | CloudLink |
| PATCH | `/api/cloud-links/:id` | 更新链接或主标记 | `provider`、`url`、`password`、`isPrimary`、`note` 的子集 | CloudLink |
| DELETE | `/api/cloud-links/:id` | 删除链接 | — | — |
| POST | `/api/cloud-links/:id/test-download` | 测试下载并按 MD5 补链 | 无 | 下载文件名、是否压缩包、解压后文件的校验和、匹配到的 ROM，以及是否已把该地址加到这些 ROM |
| POST | `/api/cloud-links/:id/transfer` | 预留转存 | 无 | 第一期固定 `501`，错误码 `TRANSFER_NOT_IMPLEMENTED` |

`GET /api/cloud-links` 的 `ownerIds` 是逗号分隔的 1 到 100 个归属 id，一次返回这些归属下的链接。必须同时提供 `ownerType`，不能与 `ownerId` 同时使用。

`provider` 只能是 `ctfile`、`baidu`、`tianyi`、`115`。提取码一律写入 `password`。同一主人下新的主链接会取消旧的主标记。重复的提供方加规范化 URL 返回已有记录，并在空的 `password` 上补提取码。

`POST /api/cloud-links/:id/test-download` 下载该链接指向的文件。若是 zip，先解压再计算每个文件的 MD5。游戏库中已有相同 MD5、且平台一致的 ROM 时，把这条网盘地址加到那些 ROM 上；地址已存在则不重复添加。当前 ROM 还没有 MD5、且解压后只有一个文件时，把大小和校验和写回当前 ROM。下载结果不写入仓库存储。目前可直接取得城通网盘单文件分享，以及其他网盘的直链；返回网页或需要登录时失败。暂不支持 rar、7z 和文件夹分享。

## scrape

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/scrape/sources` | 数据源状态 | — | `id`、`label`、`configured`、`note` |
| POST | `/api/scrape/search` | 预览搜索，不落库 | `source`、`query`，可选 `platformId` | `{ data: [...] }`，每项含 `sourceId`、`title`、`platformCode`、`year`、`region` |
| POST | `/api/scrape/jobs` | 入队补缺 | `source`、`scope`、`ids`、`mode` | 任务：`id`、`status`、`source`、`scope`、`createdAt` |
| GET | `/api/scrape/jobs` | 任务列表 | `status`、`source`、`scope`、`scheduleId`、`q`、`page`、`pageSize` | 任务摘要 |
| GET | `/api/scrape/jobs/:id` | 任务详情 | — | 摘要加 `progress`（`done`、`total`）、`errors`（短消息列表）、`media`（各状态数量）、`resumeAt` |
| GET | `/api/scrape/jobs/:id/items` | 任务条目 | 可选 `status`、`gameId`、分页 | 条目、候选和映射结果 |
| GET | `/api/scrape/jobs/:id/items/:itemId` | 单个条目 | — | 条目、`rawPayload`、`normalized` |
| POST | `/api/scrape/jobs/:id/items/:itemId/confirm` | 确认候选并继续 | `sourceId` | 更新后的条目 |
| POST | `/api/scrape/jobs/:id/retry` | 重试失败条目和失败媒体 | — | 任务摘要 |
| GET | `/api/scrape/jobs/:id/logs` | 单个任务日志 | 可选 `level`、`q`、`from`、`to`、`order`、分页 | 日志列表 |
| GET | `/api/scrape/logs` | 全部刮削日志 | 上述筛选，另可加 `jobId`、`source` | 日志列表 |
| POST | `/api/scrape/schedules` | 创建定时计划 | `source`、`scope`、`ids`、`cron`，可选 `timezone`、`enabled` | 定时计划 |
| GET | `/api/scrape/schedules` | 定时计划列表 | 可选 `source`、`scope`、分页 | 定时计划列表 |
| GET | `/api/scrape/schedules/:id` | 定时计划详情 | — | 定时计划 |
| PATCH | `/api/scrape/schedules/:id` | 修改定时计划 | 创建字段的子集 | 定时计划 |
| DELETE | `/api/scrape/schedules/:id` | 删除定时计划 | — | `204` |
| POST | `/api/scrape/schedules/:id/run` | 立即执行定时计划 | — | 任务摘要 |
| POST | `/api/scrape/launchbox/import` | 导入 LaunchBox 官方压缩包 | 可选 `force` | `202`，导入状态 |
| GET | `/api/scrape/launchbox` | LaunchBox 索引状态 | — | `configured`、`index`、`import` |
| GET | `/api/scrape/games/:id/sources` | 查看游戏保存的来源资料 | — | `{ data: [...] }`，含 `rawPayload`、`normalized`、`fetchedAt` |

`scope` 取 `game`、`release`、`rom`、`platform`、`library`。`platform` 的 `ids` 是平台 id。`library` 时 `ids` 为空，表示当前库中的全部游戏。`mode` 第一期只有 `fill-gaps`，省略时默认为该值。

任务写入对应来源的 BullMQ 队列。任务状态为 `queued`、`running`、`retrying`、`paused`、`awaiting-confirmation`、`completed`、`completed-with-errors`、`failed`。媒体下载全部结束后任务才进入最终状态。Redis 不可用时，创建任务返回 `503`，错误码 `QUEUE_UNAVAILABLE`。

日志级别为 `info`、`warn`、`error`，默认按时间倒序。定时计划的默认时区为 `Asia/Shanghai`。上一次由同一计划创建的任务仍在执行时，本次定时触发会跳过。

搜索接口同步返回少量候选，供操作者确认身份。确认后的写入只发生在任务里。来源未配置密钥时，`configured` 为 false，建任务返回 `409`，错误码 `SOURCE_NOT_CONFIGURED`。LaunchBox 的「已配置」指元数据压缩包索引可用，不是 API Key。

## download

客户端队列放在本机。服务端只登记「要下载哪一条」，用来去重和给出校验信息。

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/download/tasks` | 登记下载 | `romId`，或整包场景下的 `releaseId` | `id`、`status`、`romId`、`releaseId`、`size`、`sha1`、`contentPath` |
| GET | `/api/download/tasks` | 未完成登记 | 可选 `status` | 任务列表 |
| GET | `/api/download/tasks/:id` | 登记详情 | — | 同上，Rom 任务附带校验和；Release 任务附带主整包链接 |
| DELETE | `/api/download/tasks/:id` | 取消登记 | — | 不删除库内文件 |

客户端开始传输前调用 POST 登记，并保存返回的登记 id；重试和续传沿用该登记。移除本机记录不会删除服务端登记。同一 `romId` 已有未完成登记时，POST 返回那条登记，并带 `deduplicated: true`。文件字节仍从 `GET /api/roms/:id/content` 读取。`releaseId` 任务在第一期不打包文件，只返回该发行的主 CloudLink，状态为 `link-only`。

## settings

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/settings` | 读取服务端目录 | — | `libraryDir`、`defaultLibraryDir`、`romScanDirs` |
| PATCH | `/api/settings` | 修改游戏仓库目录或扫描目录 | `libraryDir`、`romScanDirs` 的子集 | 同上 |

`libraryDir` 必须是绝对路径。修改时服务端把当前仓库文件迁到新目录，新目录必须为空。新目录位于当前目录内部，或包含当前目录时，返回 `422`。`roms.json` 和 `rom-paths.json` 随仓库根目录一起迁移。扫描任务执行期间修改 `libraryDir` 返回 `409`，错误码 `ROM_SCAN_JOB_ACTIVE`。

`romScanDirs` 是扫描目录的绝对路径列表，可以为空数组。写入的每一项必须是已经存在的绝对目录，否则返回 `422`。`POST /api/roms/import-scan` 使用这份已保存的列表；修改列表只影响之后创建的扫描任务。

## auth

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | 登录 | `username`、`password` | `token`、`expiresAt` |
| POST | `/api/auth/logout` | 注销 | — | `204`。令牌失效 |
| GET | `/api/auth/me` | 当前身份 | — | `id`、`name` |

凭据与 `AUTH_USERNAME`、`AUTH_PASSWORD` 比较。不匹配返回 `401`，错误码 `AUTH_INVALID`。第一期没有注册、改密和刷新令牌接口。改密就是改环境变量后重新登录。

## 实现顺序

M2 按这个顺序接通：auth、platforms、games、releases、roms 与 content、media、cloud-links、download 登记、scrape 的 sources 与 jobs 壳。M3 接通刮削 worker 和媒体下载队列。`transfer` 保持 `501`，直到单独的里程碑决定实现某个提供方。

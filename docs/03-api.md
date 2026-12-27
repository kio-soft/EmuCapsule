# HTTP API

服务端以 REST 暴露仓库。所有业务路径挂在 `/api` 下。本文列出方法、路径、用途和字段概要，供 M2 实现。这里没有控制器、没有请求示例代码。

相关文档：[数据模型](02-data-model.md)、[刮削](04-scraping.md)、[网盘](05-cloud-storage.md)。

## 共通约定

- 前缀：`/api`。版本暂不另加路径段；有不兼容变更时再引入 `/api/v2`。
- 认证：除 `POST /api/auth/login` 外，请求头携带 `Authorization: Bearer <token>`。
- 主键：字符串。具体生成方式在 M1 选定后全库统一。
- 时间：ISO 8601，UTC。
- 字段名：camelCase。
- 成功删除：`204`，无响应体。
- 创建：`201`，响应体为创建后的资源。
- 分页与错误体的形状见 [协作约定](08-conventions.md)。列表接口都接受 `page`、`pageSize`，并在需要时接受 `q`。

下面「响应」只写资源字段，分页接口外面还有 `data` 与 `meta`。

## platforms

平台只读，数据来自种子。

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/platforms` | 平台列表 | 可选 `q` | `id`、`code`、`name`、`manufacturer` |
| GET | `/api/platforms/:id` | 平台详情 | — | 同上 |

未知 id 返回 `404`，错误码 `PLATFORM_NOT_FOUND`。

## games

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/games` | 分页检索 | `q`、`platformId`、`page`、`pageSize` | `id`、`title`、`platformId`、`releaseYear`、`coverMediaId`、`releaseCount` |
| POST | `/api/games` | 创建游戏 | `title`、`platformId`，可选 `sortTitle`、`description`、`developer`、`publisher`、`releaseYear` | Game |
| GET | `/api/games/:id` | 游戏详情 | — | Game 字段，加 `releases` 摘要：`id`、`title`、`region`、`variantType`、`romCount` |
| PATCH | `/api/games/:id` | 更新游戏 | 上列字段的子集 | Game。被改字段记入 `userEditedFields` |
| DELETE | `/api/games/:id` | 删除游戏 | — | 仍有 Release 时 `409`，错误码 `GAME_HAS_RELEASES` |

`coverMediaId` 由服务端按封面回退规则算好，方便列表不必自己拼媒体。详情里的完整媒体仍走 media 接口。

## releases

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/games/:gameId/releases` | 某游戏的发行 | 可选 `region`、`variantType` | Release 摘要与 `romCount` |
| POST | `/api/games/:gameId/releases` | 创建发行 | `title`、`region`、`variantType`，可选 `baseReleaseId`、`language`、`revision` | Release |
| GET | `/api/releases/:id` | 发行详情 | — | Release，加关联 Rom 的 `id`、`fileName`、`size`、`sha1`、`discNumber`，以及整包链接数量 |
| PATCH | `/api/releases/:id` | 更新发行 | 字段子集 | Release。改动记入 `userEditedFields` |
| DELETE | `/api/releases/:id` | 删除发行 | — | 删除关联与整包链接，不删除 Rom 文件 |
| POST | `/api/releases/:id/roms/:romId` | 关联 ROM | 可选 `discNumber`、`sortOrder` | 关联：`releaseId`、`romId`、`discNumber`、`sortOrder` |
| DELETE | `/api/releases/:id/roms/:romId` | 解除关联 | — | 不删除 Rom |

创建和更新时校验：`region`、`variantType` 在词表内；`baseReleaseId` 属于同一 Game、不是自己、且不会成环。平台不一致的 Rom 返回 `422`，错误码 `PLATFORM_MISMATCH`。

## roms

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/roms` | 分页检索 | `q`、`platformId`、`sha1`、`page`、`pageSize` | `id`、`platformId`、`fileName`、`size`、`sha1` |
| POST | `/api/roms` | 上传并登记 | `multipart`：`file`、`platformId`，可选 `fileName`、`notes` | Rom，含 `crc32`、`md5`、`sha1`、`storageKey` |
| GET | `/api/roms/:id` | ROM 详情 | — | Rom 字段，加所属 Release 摘要、单文件 CloudLink |
| PATCH | `/api/roms/:id` | 改显示名或备注 | `fileName`、`notes` | Rom。不接受客户端改校验和 |
| DELETE | `/api/roms/:id` | 删除记录 | — | 按引用计数决定是否删除字节 |
| GET | `/api/roms/:id/content` | 下载文件 | — | 文件流。头里带 `Content-Length`、`X-Checksum-Crc32`、`X-Checksum-Md5`、`X-Checksum-Sha1` |

相同 SHA-1 再次上传时复用字节，响应仍是调用者这次登记的 Rom 记录，并带 `deduplicated: true`，便于界面说明没有存两份文件。

## media

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/media` | 按主人查询 | `ownerType`、`ownerId`，可选 `mediaType`、`region`、`source` | MediaAsset 列表 |
| POST | `/api/media` | 手工上传 | `multipart`：`file`、`ownerType`、`ownerId`、`mediaType`，可选 `region` | MediaAsset，`source = upload` |
| GET | `/api/media/:id` | 媒体详情 | — | MediaAsset |
| GET | `/api/media/:id/content` | 读取字节 | — | 文件流 |
| DELETE | `/api/media/:id` | 删除媒体 | — | 同时删除存储字节 |

`ownerType` 为 `game`、`release` 或 `rom`。三个归属在服务端写成恰有一个非空。刮削产生的媒体不走 POST，由 worker 直接写入，以免接口绕过比对键。

列表缺少 `ownerType` 或 `ownerId` 时返回 `400`，错误码 `MEDIA_OWNER_REQUIRED`。

## cloud-links

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/roms/:romId/cloud-links` | 单文件链接 | — | CloudLink 列表 |
| POST | `/api/roms/:romId/cloud-links` | 新增单文件链接 | `provider`、`url`，可选 `password`、`isPrimary`、`note` | CloudLink |
| GET | `/api/releases/:releaseId/cloud-links` | 整包链接 | — | CloudLink 列表 |
| POST | `/api/releases/:releaseId/cloud-links` | 新增整包链接 | 同上 | CloudLink |
| PATCH | `/api/cloud-links/:id` | 更新链接或主标记 | `url`、`password`、`isPrimary`、`note` 的子集 | CloudLink |
| DELETE | `/api/cloud-links/:id` | 删除链接 | — | — |
| POST | `/api/cloud-links/:id/transfer` | 预留转存 | 无 | 第一期固定 `501`，错误码 `TRANSFER_NOT_IMPLEMENTED` |

`provider` 只能是 `ctfile`、`baidu`、`tianyi`、`115`。提取码一律写入 `password`。同一主人下新的主链接会取消旧的主标记。重复的提供方加规范化 URL 返回已有记录，并在空的 `password` 上补提取码。

## scrape

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| GET | `/api/scrape/sources` | 数据源状态 | — | `id`、`label`、`configured`、`note` |
| POST | `/api/scrape/search` | 预览搜索，不落库 | `source`、`query`，可选 `platformId` | `sourceId`、`title`、`platformCode`、`year`、`region` |
| POST | `/api/scrape/jobs` | 入队补缺 | `source`、`scope`、`ids`、`mode` | 任务：`id`、`status`、`source`、`scope`、`createdAt` |
| GET | `/api/scrape/jobs` | 任务列表 | `status`、`source`、`page`、`pageSize` | 任务摘要 |
| GET | `/api/scrape/jobs/:id` | 任务详情 | — | 摘要加 `progress`（`done`、`total`）、`errors`（短消息列表） |

`scope` 取 `game`、`release`、`rom`、`library`。`library` 时 `ids` 为空，表示当前库中该来源能识别的条目。`mode` 第一期只有 `fill-gaps`。

搜索接口同步返回少量候选，供操作者确认身份。确认后的写入只发生在任务里。来源未配置密钥时，`configured` 为 false，建任务返回 `409`，错误码 `SOURCE_NOT_CONFIGURED`。LaunchBox 的「已配置」指元数据压缩包索引可用，不是 API Key。

## download

客户端队列放在本机。服务端只登记「要下载哪一条」，用来去重和给出校验信息。

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/download/tasks` | 登记下载 | `romId`，或整包场景下的 `releaseId` | `id`、`status`、`romId`、`releaseId`、`size`、`sha1`、`contentPath` |
| GET | `/api/download/tasks` | 未完成登记 | 可选 `status` | 任务列表 |
| GET | `/api/download/tasks/:id` | 登记详情 | — | 同上，Rom 任务附带校验和；Release 任务附带主整包链接 |
| DELETE | `/api/download/tasks/:id` | 取消登记 | — | 不删除库内文件 |

同一 `romId` 已有未完成登记时，POST 返回那条登记，并带 `deduplicated: true`。文件字节仍从 `GET /api/roms/:id/content` 读取。`releaseId` 任务在第一期不打包文件，只返回该发行的主 CloudLink，状态为 `link-only`。

## auth

| 方法 | 路径 | 用途 | 请求 | 响应 |
| --- | --- | --- | --- | --- |
| POST | `/api/auth/login` | 登录 | `username`、`password` | `token`、`expiresAt` |
| POST | `/api/auth/logout` | 注销 | — | `204`。令牌失效 |
| GET | `/api/auth/me` | 当前身份 | — | `id`、`name` |

凭据与 `AUTH_USERNAME`、`AUTH_PASSWORD` 比较。不匹配返回 `401`，错误码 `AUTH_INVALID`。第一期没有注册、改密和刷新令牌接口。改密就是改环境变量后重新登录。

## 实现顺序

M2 按这个顺序接通：auth、platforms、games、releases、roms 与 content、media、cloud-links、download 登记、scrape 的 sources 与 jobs 壳。刮削 worker 真正调用外部来源属于 M3。`transfer` 保持 `501`，直到单独的里程碑决定实现某个提供方。

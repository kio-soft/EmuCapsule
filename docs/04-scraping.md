# 元数据刮削

刮削把外部资料补进已有的 Game、Release 和 MediaAsset。适配器负责访问某一个来源，仓库负责决定写到哪里、写不写。

相关文档：[架构](01-architecture.md)、[数据模型](02-data-model.md)、[API](03-api.md)。

## ScrapeAdapter

每个数据源实现同一个适配器。三个方法的职责：

| 方法 | 输入 | 输出 | 职责 |
| --- | --- | --- | --- |
| `fetchSearch` | `query`，可选 `platformCode`、文件校验和 | 候选列表 | 找可能的条目，不写数据库 |
| `fetchGameDetail` | 来源侧 `sourceId`，可选 `platformCode` | 规范化详情 | 标题、简介、开发发行、年份、类型、地区信息 |
| `listMedia` | 来源侧 `sourceId`，可选 `platformCode` | 媒体清单 | 每项含 `mediaType`、`region`、可下载的地址 |

候选字段：`source`、`sourceId`、`title`、`platformCode`、`year`、`region`。详情字段：多语言标题、简介、`developer`、`publisher`、`releaseYear`、类型列表、来源编号。媒体项字段：`mediaType`、`region`（没有则空）、下载地址、来源原始类型名。

适配器不做这些事：选择 Game 还是 Release、合并重复媒体、遵守 `userEditedFields`、把字节写入存储。那些在适配器之外统一处理。

规范化后的 `platformCode` 使用本仓库的 Platform.code。各来源的原始平台号只在适配器内部出现。

## 五个数据源

凭证名称与 `.env.example` 一致。未配置的来源在 `/api/scrape/sources` 里显示为未配置，任务直接拒绝。

### screenscraper

ScreenScraper（api.screenscraper.fr 的 WebAPI v2）面向模拟器前端，能按校验和、文件名和平台认出 ROM，并提供封面、截图等多种媒体。匹配质量适合挂到 Release 和 Rom。

认证：

- 开发者 `devid` 与 `devpassword` 需向 ScreenScraper 申请。官方要求调用方说明软件用途；密钥不能写进公开仓库。
- 每次调用还要带 `softname`（固定为 `emucapsule`）以及用户的 `ssid`、`sspassword`。
- 环境变量：`SCREENSCRAPER_DEV_ID`、`SCREENSCRAPER_DEV_PASSWORD`、`SCREENSCRAPER_SOFTNAME`、`SCREENSCRAPER_USER`、`SCREENSCRAPER_PASSWORD`。

限制：

- 额度跟用户等级和贡献有关，不是固定常数。实现时先读用户信息接口，采用返回的 `maxthreads`、`maxrequestspermin`、`maxrequestsperday`、`maxrequestskoperday`。
- HTTP 429 表示达到每分钟线程限制，430 表示当日额度用尽，431 表示未识别 ROM 的当日额度用尽。遇到 430 或 431，该来源的队列停到下一个额度窗口。
- 按名称搜索的结果有数量上限。有校验和时优先用校验和查询，名称搜索只作候选。

### launchbox

LaunchBox Games Database（gamesdb.launchbox-app.com）资料全，适合补开发商、类型和盒图。截至本文编写时，**没有官方公开的 REST API**。站点上可见的未公开接口会返回 429，不能当作集成方式。

认证：

- 不设置 API Key。
- `LAUNCHBOX_METADATA_ARCHIVE_URL` 指向官方元数据压缩包，默认 `https://gamesdb.launchbox-app.com/Metadata.zip`。

限制与接法：

- 操作者调用 `POST /api/scrape/launchbox/import` 把压缩包导入本地索引。`fetchSearch` 与 `fetchGameDetail` 查这份索引。索引超过 `LAUNCHBOX_REFRESH_HOURS` 后，任务开始前刷新；刷新失败时继续使用已有索引。
- 压缩包是否包含图片二进制、图片文件名能否还原成可下载地址，以包内实际内容为准。不能还原的媒体项直接跳过。
- 不抓取网页，不调用 `api.gamesdb.launchbox-app.com` 一类未公开地址。
- 导入是批量行为，不占用按请求计费的配额；重复导入按压缩包的标识跳过未变化的版本。

### regvault

REG-Vault（api.regvault.org）提供复古游戏元数据、地区变体和盒图，并用 ROM 哈希查询。适合在已有校验和时精确补资料。

认证：

- 文档标明的元数据路由不需要账号。免费使用按 IP 限制。
- 可选 `REGVAULT_API_KEY` 留给 Pro。没有密钥时走免费档。
- `REGVAULT_API_BASE` 默认 `https://api.regvault.org`。

限制（以公开文档为准）：

- 免费档：元数据接口每个 IP 每天 1000 次，突发每分钟 100 次。
- Pro：文档写明软顶每秒 60 次。
- 有用的读取路径：`GET /api/v1/browse` 做搜索，`GET /api/v1/game/:system/:hash` 按哈希取详情，`GET /api/v1/variants/:system/:hash` 取地区变体。变体结果优先映射成多个 Release 候选，由操作者确认后再建发行。

### hfsplay

HFS-DB（db.hfsplay.fr）是 HFSPlay 的游戏资料库，媒体种类多，名称搜索偏宽。适合在其他来源缺图时补媒体。

认证：

- 官方 FAQ 说明有 API，凭据通过 Discord 的 `#hfsdb` 或维护者联系发放，不公开注册。
- 社区前端以 `用户名:密码` 的开发者登录使用。对应 `HFSPLAY_USER`、`HFSPLAY_PASSWORD`。
- 适配器使用 `HFSPLAY_API_BASE`，默认 `https://db.hfsplay.fr/api/v1`。通过 `/auth/token` 取得令牌，再查询 `/games` 和 `/games/:id`。未配置凭据时不发送请求。

限制：

- 名称搜索是包含匹配，「1942」会带回所有标题里含这段文字的条目。自动任务在有多个候选时不自行选第一条，改为留下待确认。
- 有 MD5 时优先用 MD5 查询。
- 维护者未给出数字额度之前，队列并发为 1，请求之间留出固定间隔。拿到书面额度后再改并发。
- 已知媒体种类包括 2D/3D 盒图、背面、截图、标题画面、logo、圆标、marquee、卡带、碟面、fanart、手册、视频、bezel。映射到本仓库 `mediaType` 时，对不上的项丢弃并在任务错误里记原始类型名。

### igdb

IGDB（api.igdb.com/v4）由 Twitch 提供，擅长简介、封面和截图，弱于 ROM 哈希。结果主要挂在 Game 层。

认证：

- 在 Twitch 开发者后台注册机密应用，取得 Client ID 与 Client Secret。
- 服务端用 client credentials 向 `https://id.twitch.tv/oauth2/token` 换取应用访问令牌，请求头携带 `Client-ID` 和 `Authorization: Bearer`。
- 环境变量：`IGDB_CLIENT_ID`、`IGDB_CLIENT_SECRET`。Secret 和访问令牌都不下发到桌面端。
- 官方条款：非商业使用免费；商业用途需另行联系。本项目按操作者自用的库来设计。

限制：

- 每秒最多 4 个请求，同时未完成的请求最多 8 个。超过返回 429。
- 查询体使用 Apicalypse，常用端点是 games、covers、screenshots、artworks。
- 没有 ROM 哈希。匹配只用规范化标题加平台，多个候选时等待确认。
- 媒体基本没有「这个地区的这次发行」的粒度，默认归属 Game。`region` 留空。

## 统一映射

匹配按这个顺序，命中即停：

1. 校验和（crc32、md5 或 sha1）加上平台。
2. 已经保存的 `(source, sourceId)`。
3. 规范化标题加上平台。标题比较忽略大小写、标点和商标符号。

第 3 步若有多条候选，任务停在待确认，不新建 Game，也不把资料写进分数最高的那条。操作者在刮削页点选之后，系统记下 `sourceId`，以后走第 2 步。

写入文本时只补空字段。`userEditedFields` 里的字段跳过。来源给出的地区信息若能对应到已有 Release，则写入该 Release 的空字段；对不上时保留在任务结果里，不自动新建 Release。新建发行是操作者的动作。

语言：简介优先中文，其次英文，再是来源的默认语言。已有中文简介时，不用英文覆盖。

## 媒体归属

| 内容 | 主人 | 说明 |
| --- | --- | --- |
| 全发行通用的封面、简介配图 | Game | 来源没有按地区区分时放这里 |
| 某个地区或某次发行的盒图、标题画面、背面 | Release | 来源带地区，且库里有对应 Release |
| 某一份转储才有的卡带或标签照片 | Rom | 来源明确绑到这份校验和 |
| 来源只有游戏级图片，库里却有多个 Release | Game | 放在 Game，让界面回退，不复制到每个发行 |

来源带了地区、库里还没有那个 Release 时，这张图先不落库，任务里记一条「缺少对应发行」。避免把日版盒图写进 Game，让所有发行都用上它。

`mediaType` 对照由每个适配器自己的表完成，输出必须已经是仓库词表中的值。

## 增量补缺

文本补缺比较的是「字段是否为空」以及「是否在 `userEditedFields`」。

媒体补缺的比对键：

```
(ownerType, ownerId, mediaType, region, source)
```

- 键已存在且 `status = stored`、文件仍在：跳过，不重新下载。即使来源地址发生变化，也保留已有文件。
- 键已存在且 `status = pending`：由原任务继续下载，不重复入队。
- 键不存在且来源提供了地址：写入 `status = pending` 的 MediaAsset，保存 `sourceUrl`，并把下载任务放进 `media.fetch`。
- 键已存在但是 `missing` 或 `failed`，或已保存的文件丢失：来源提供地址时重新下载。
- 同一响应中相同键有多条媒体时，只取优先级最高的一条。
- 某个媒体类型在该游戏的这个来源下完全没有可用媒体：在 Game 上记录一条 `region` 为空、`status = missing` 的记录。重复执行不重复创建。之后该类型出现时，删除被取代的缺失占位记录。
- 媒体下载返回 `404` 或 `410` 时记为 `missing`。其他下载错误在重试耗尽后记为 `failed`。
- 下载成功后记录 `stored`，并保存 SHA-1（`checksum`）、CRC32、MD5、大小和图片尺寸。
- `region` 为空也参与比较。空地区和 `jp` 是两张图。
- 五个来源互不覆盖。界面按回退规则挑选要显示的那一张。
- 手工上传的 `source = upload` 不会被同类型的刮削结果替换。

整库任务可以重复执行。第二次应当只剩下少量新的空字段和新的媒体键。

补缺任务支持单个游戏、发行、ROM、整个平台和整库，也可以通过定时计划触发。ROM 必须关联到唯一的游戏；关联多个游戏时，改为按游戏刮削。

## 限速与合规

- 一个来源一条 BullMQ 队列。并发和间隔写在该来源的策略里，不写死成全局常数。
- 收到 429 时按 `Retry-After` 后退；没有这个头就指数后退，并降低该队列并发。
- 当日额度用尽后，队列暂停到下一个窗口，任务状态写明原因。
- 只使用本文列出的官方或许可入口。LaunchBox 不用未公开接口。HFS-DB 不在凭据发放前抓网页。
- 密钥放在服务端环境变量。日志可以打来源名和 HTTP 状态，不打密钥、口令和完整授权头。
- 刮削来的文字和图片进入操作者自己的库。本仓库的 MIT 许可证不覆盖这些内容，也不授予再分发权利。
- 适配器不提供「按游戏名到网上找 ROM」的能力。输入是库里已有的条目和操作者给出的文件。

临时错误按指数退避重试，默认最多尝试 3 次，由 `SCRAPE_MAX_ATTEMPTS` 和 `SCRAPE_RETRY_DELAY_MS` 配置。限速和额度暂停不计入普通重试次数。服务端每 30 秒检查一次，恢复数据库中待处理但队列中已丢失的任务。

## 密钥怎么配置

第一期只认环境变量，模板在根目录和 `apps/server/.env.example`。

| 来源 | 变量 | 何时算已配置 |
| --- | --- | --- |
| ScreenScraper | `SCREENSCRAPER_DEV_ID`、`SCREENSCRAPER_DEV_PASSWORD`、`SCREENSCRAPER_USER`、`SCREENSCRAPER_PASSWORD` | 四项都非空。`SCREENSCRAPER_SOFTNAME` 默认为 `emucapsule` |
| LaunchBox | `LAUNCHBOX_METADATA_ARCHIVE_URL` | 索引已成功导入 |
| REG-Vault | `REGVAULT_API_BASE` | 有基地址即可。`REGVAULT_API_KEY` 可空 |
| HFS-DB | `HFSPLAY_USER`、`HFSPLAY_PASSWORD` | 两项都非空 |
| IGDB | `IGDB_CLIENT_ID`、`IGDB_CLIENT_SECRET` | 两项都非空，且能换到访问令牌 |

设置页在 M5 展示每一行的已配置状态。第一期不把「在界面里修改密钥」算进验收；密钥变更通过改环境并重启服务端完成。若以后改为界面写入，也只写入服务端，响应里仍然不回显。

## 落地顺序

M3 先做适配器接口、ScreenScraper 与 REG-Vault（两者都有稳定的公开契约和哈希匹配），同时做补缺比对和媒体队列。其后做 IGDB 的游戏级补简介，再做 LaunchBox 压缩包索引，最后在凭据和文档到位后接 HFS-DB。界面上的确认候选属于 M3 的 API 与 M4 的页面合在一起验收。

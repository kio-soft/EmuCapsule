# 架构

时光游戏舱是一个 pnpm monorepo。桌面端负责浏览和本机队列，服务端负责权威数据和文件。刮削是异步任务，不放在请求线程里做完。

相关文档：[数据模型](02-data-model.md)、[刮削](04-scraping.md)、[路线图](07-roadmap.md)。

## Monorepo

```
apps/server      HTTP API、数据库、队列、文件存储
apps/desktop     Tauri 壳 + Vue 界面
packages/shared  双方都要一致的类型与常量
docs             设计说明，不参与构建
```

依赖方向是单向的：`desktop` 和 `server` 都可以依赖 `shared`。`shared` 不依赖任何一个应用，也不访问网络、数据库或文件系统。`desktop` 不引用 `server` 的源码，只通过 HTTP 交谈。

根目录 `package.json` 只保留 workspace 脚本。各应用自己的依赖在对应的 `package.json` 里声明。

## 客户端与服务端

**服务端**是唯一的写入权威：

- 保存 Game、Release、Rom、MediaAsset、CloudLink 和刮削任务。
- 通过 `StorageService` 保存媒体字节，以及仍留在仓库里的 ROM 副本。
- 按操作者指定的扫描目录登记本机 ROM，文件留在原处。
- 校验登录，执行分页查询，把刮削请求放进队列。
- 对外提供文件下载，并在响应里带上大小和校验和。

**客户端**是操作界面：

- 用 Pinia 保存当前列表、详情和本机下载队列。
- 通过 `src/api` 调用 `/api`。
- 把下载到的文件放在本机目录，并用服务端给出的校验和核对。
- 展示网盘链接。第一期不在客户端里实现各家网盘的登录或转存。

Tauri 负责窗口和本机文件。桌面端通过 Tauri 命令写入下载目录，并把下载记录保存在应用数据目录。浏览器模式使用用户选择的目录或浏览器持久存储。业务请求走 HTTP，不把数据库连接放进桌面进程。

第二期的模拟器管理与启动接口定义在 `packages/shared/src/types/emulator.ts`。客户端的 `apps/desktop/src/emulators.ts` 提供占位实现，所有操作返回尚未实现，不启动进程。

第一期鉴权是单用户：服务端用环境变量里的用户名和密码签发令牌，客户端保存令牌并在请求头携带。多用户、注册和权限分级不在第一期。

## 存储抽象

`apps/server/src/modules/storage` 是仓库内文件字节的唯一出入口。业务模块对仓库副本和媒体只提交逻辑键和字节，不拼接磁盘路径，也不直接调用对象存储 SDK。扫描得到的 ROM 由 `rom-paths.json` 记下原路径，读取时再按这些路径取字节。

`StorageService` 需要表达的能力：

- 按键写入、读取、删除。
- 查询是否存在、读取大小。
- 计算并返回校验和，供 Rom 记录使用。

驱动由 `STORAGE_DRIVER` 选择：

- `local`：写到游戏仓库目录下面。默认目录是 `STORAGE_LOCAL_ROOT`，登录后可在设置页改成其他绝对路径；已有文件会迁到新目录，选择结果保存在服务端 `data/runtime-settings.json`。同一文件还保存扫描目录列表 `romScanDirs`。
- `s3`：预留给 MinIO 或兼容 S3 的服务。环境变量先留好，驱动留空实现，直到有明确的部署需求。

扫描导入是登记 ROM 的默认方式。操作者在设置页保存若干已存在的绝对目录。开始扫描时选择一个平台，并指定要导入的扩展名，服务端递归遍历这些目录。普通文件和 zip 内的文件都按扩展名筛选，不匹配的文件（例如存档、说明文本）直接忽略，只在结果里给出数量。zip 总会打开检查，rar 和 7z 仍按不支持处理。普通文件直接计算校验和；`.zip` 先解到仓库 `.tmp`，对包内文件计算 MD5，规则与网盘试下载相同：只支持 zip，嵌套 zip 再解一层。zip 内文件用包内文件名，不用 zip 文件名。损坏的 zip，以及 rar、7z，记入这次扫描的失败项，不中断整次扫描。跳过 `__MACOSX`、`.DS_Store` 和 `Thumbs.db`。扫描结束后删除临时解压文件。用户目录里的 ROM 和 zip 不移动、不删除，也不复制进仓库 `roms/`。

扫描导入是后台任务。HTTP 请求只校验参数、创建任务并立即返回，扫描在同一个 Nest 进程里继续执行，客户端轮询进度。扫描依赖服务端本机的目录和进程内缓存的索引，因此不经过 BullMQ，也不依赖 Redis。同一时间只执行一个扫描任务，执行期间不能迁移游戏仓库目录。任务可以取消，已经导入的 ROM 保留。路径索引在扫描过程中分批写入，中途取消或失败时也会保存已导入部分。任务状态和结果只保存在进程内存里，服务端重启后丢失；扫描可以安全重做，重新扫描即可补齐。

每个 MD5 可以对应多条绝对路径。对照关系写在当前游戏仓库根目录的 `rom-paths.json`，与 `roms.json` 并列。仓库目录在设置里改过之后，这两个文件仍跟着当前仓库根目录走。同一 MD5 下去重相同的 `path` 与 `fileName`。重扫时，仍存在的路径保留，已经消失的路径从索引去掉。形状示例：

```json
{
  "0123...abcd": [
    { "path": "D:\\Games\\FC\\mario.zip", "fileName": "mario.nes", "archive": "zip" },
    { "path": "D:\\Games\\FC\\mario.nes", "fileName": "mario.nes" }
  ]
}
```

校验和、出现过的文件名和单文件网盘链接集中记在游戏仓库根目录的 `roms.json`，按 MD5 索引。每条记录包含 `crc32`、`md5`、`sha1`、`size`、`fileNames` 和 `cloudLinks`。扫描、上传、改名或增删文件名时按 MD5 更新对应条目，没有仓库副本也可以追加条目、文件名和网盘链接。MD5 尚不存在时追加校验和与大小；MD5 已存在但文件名未记录时，把新文件名并入 `fileNames`。MD5 相同但 SHA-1 或大小不同时跳过该文件，并在扫描结果里报告冲突。链接新增、修改或删除后，只要该 MD5 已有目录条目，就重写该条目的 `cloudLinks`。服务端启动时，若各 ROM 目录里还留有旧的 `checksums.json`、`filenames.txt` 或 `cloud-links.json`，会合并进 `roms.json` 后删除这些分散文件。旧布局的 ROM 文件也会在启动时迁到 MD5 目录。媒体文件仍以 SHA-1 作为文件名。

已经入库的仓库文件继续留在 `roms/<MD5 前两位>/<MD5>/<MD5><原扩展名>`，例如 `<MD5>.nes`。ROM 目录只放文件本体。相同 MD5 且 SHA-1 一致的仓库副本共用一份字节；若 MD5 相同而 SHA-1 不同，上传会被拒绝。`POST /api/roms` 仍可把文件复制进仓库，桌面端不再提供上传入口。数据库里可以有多条 Rom 记录指向同一存储键，删除某条带存储键的记录时先减少引用，引用归零再删仓库文件。扫描得到、没有存储键的 Rom，删除时只去掉记录和路径索引，不删用户原文件。媒体文件走 `StorageService`，键空间和 ROM 分开，避免互相覆盖。

下载和「有本地文件」按实际还能读到的字节判断。有仓库 `storageKey` 且文件仍在时读仓库；否则从 `rom-paths.json` 取第一条仍存在的路径。若该路径是 zip，按记录的包内文件名解压后输出。`hasFile` 在仓库文件存在，或索引中至少有一条仍存在的路径时为 true。

操作者可以从设置页检查缺失文件。服务端对照带存储键的 Rom，找出仓库里已经不存在的文件；没有存储键、但 `rom-paths.json` 里记过路径的 Rom，在全部路径都找不到时也列入缺失。列出后由操作者决定是否删除这些记录。只有网盘链接、从未写入路径索引的外部 ROM 不参与这次对照。

## 刮削 worker

刮削适配器只做三件事：搜索、取详情、列出媒体。把外部字段翻译成仓库字段、决定媒体挂在哪一层、以及是否覆盖已有数据，都放在适配器外面的同一套映射里。这样五个来源的差异停在边界上。

适配器运行在 worker 进程（或同一 Nest 进程中的 worker 角色）里。HTTP 请求只负责建任务和查状态。

LaunchBox Games Database 没有官方公开 API。它的适配器读官方发布的元数据压缩包建立本地索引，再实现同样的三个方法。它不请求未公开的网站接口。

## BullMQ 队列

Redis 同时给 BullMQ 和少量热点缓存使用。队列按数据源拆开，避免一个来源的限速拖住其他来源：

| 队列 | 用途 |
| --- | --- |
| `scrape.screenscraper` | ScreenScraper 搜索与详情 |
| `scrape.launchbox` | 对已导入的 LaunchBox 索引做匹配 |
| `scrape.regvault` | REG-Vault 查询 |
| `scrape.hfsplay` | HFS-DB 查询 |
| `scrape.igdb` | IGDB 查询 |
| `media.fetch` | 把适配器给出的媒体地址收进存储 |
| `cloud.transfer` | 预留。第一期不注册消费者 |

每个刮削队列的并发数等于该来源允许的并行度。ScreenScraper 的并行度和每日额度以 `ssuserInfos` 的返回为准；IGDB 维持在每秒 4 次以内；REG-Vault 维持在公布的每日与突发限制以内；HFS-DB 在拿到书面额度之前按单并发运行。

任务体携带：来源、范围（一条游戏、一个发行、一个 ROM 或整库）、标识列表、模式。第一期模式只有 `fill-gaps`。任务可以安全重试：补缺按比对键判断，重复执行不会复制媒体，也不会改写手工字段。

`cloud.transfer` 只占名字。将来若某个网盘提供方允许服务端转存，再给这个队列加消费者，并单独做合规审查。

## 数据流

刮削：

```
桌面端确认刮削
  → POST /api/scrape/jobs
  → API 记下任务并按来源投入 BullMQ
  → worker 调用 ScrapeAdapter
  → 统一映射写入 Game / Release 的空字段
  → 新媒体按归属层级写入 MediaAsset
  → media.fetch 把字节交给 StorageService
  → 客户端轮询任务后刷新详情
```

扫描导入与下载：

```
桌面端选择平台、指定扩展名并开始扫描
  → POST /api/roms/import-scan 创建后台任务并立即返回
  → 服务端遍历已保存的扫描目录，文件留在原处
  → 忽略扩展名不匹配的文件，zip 内的文件同样筛选
  → 写入 rom-paths.json，并按 MD5 更新 roms.json
  → 该平台尚无此 MD5 时新建未关联 Rom
  → 重复扫描只补路径和文件名，不重复建记录
  → 客户端轮询 GET /api/roms/import-scan/jobs/:jobId 显示进度和结果

桌面端把某个 Rom 加入下载队列
  → 队列按 Rom 去重
  → GET /api/roms/:id/content
  → 有仓库副本则读仓库，否则从仍存在的扫描路径或 zip 内文件取出
  → 客户端收完后比对校验和，再标记完成
```

只有链接、没有文件时：

```
桌面端登记外部 ROM 和单文件网盘链接
  → POST /api/roms/external
  → 详情页展示 CloudLink
  → 测试下载 POST /api/cloud-links/:id/test-download
  → 解压后比对 MD5，库中已有相同文件时补上网盘地址
  → POST /api/cloud-links/:id/transfer 保留路径
  → 第一期返回未实现，不进入 cloud.transfer
```

## 进程与配置

开发时预期是两个进程：NestJS 听 `PORT`，Tauri 打开本机窗口。PostgreSQL 与 Redis 在本机或邻近机器上，连接串来自环境变量。

密钥只出现在服务端环境。桌面端设置页可以显示「已配置 / 未配置」，不回显密钥，也不把密钥打进安装包。

健康检查放在 `system` 模块，后续用于确认数据库、Redis 和存储目录是否可写。它不承载业务数据。

## 这一阶段的边界

本文只规定职责和数据怎么流动。Nest 模块怎么声明、Prisma 怎么生成、Tauri 怎么打包，都从 M1 开始落地。M1 接通空的服务端和空窗口；M2 才让上面的 HTTP 和存储成为真的。

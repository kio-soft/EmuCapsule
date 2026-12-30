# 数据模型

藏品是三级结构：**Game → Release → Rom**。Rom 与 Release 是多对多。媒体和网盘链接挂在这三级的确定位置上，避免同一张封面或同一条链接说不清属于谁。

本文用文字说明关系和约束。M1 的 `apps/server/prisma/schema.prisma` 按这些实体建表。来源编号映射是 `GameSource`。刮削运行记录 `ScrapeSource`、`ScrapeJob`、`ScrapeLog` 也在 M1 建表，接口仍留到 M2 / M3。

相关文档：[API](03-api.md)、[刮削](04-scraping.md)、[网盘](05-cloud-storage.md)。

## 关系图

```
Platform 1 ────── * Game
Platform 1 ────── * Rom

Game 1 ────────── * Release
Release 0..1 ─────> Release        baseReleaseId，自引用，可空

Release * ── ReleaseRom ── * Rom   discNumber, sortOrder

MediaAsset * ──> Game | Release | Rom
                 gameId / releaseId / romId 恰有一个非空

CloudLink * ──> Rom | Release
                romId / releaseId 恰有一个非空
                单文件用 romId，整包用 releaseId
```

刮削任务、下载登记是运行记录，不属于这张藏品图。M1 已经建好 `ScrapeSource`、`ScrapeJob`、`ScrapeLog`。下载登记表 `DownloadTask` 在 M2 建立，`romId` 与 `releaseId` 恰有一个非空，同一个对象只保留一条登记。登录会话保存在 `AuthSession`，只存令牌摘要和过期时间。客户端另外持久保存本机下载记录，包括服务端地址、Rom、进度、校验和、保存位置和状态；桌面端保存在应用数据目录的 `downloads.json`，浏览器模式保存在 `localStorage`。

## Platform

平台是受控词表，初始数据由种子维护。操作者可以通过接口创建、修改和删除平台；仍有游戏或 ROM 的平台不能删除。

建议字段：`id`、`code`（如 `fc`、`snes`、`md`）、`name`、`manufacturer`。`code` 唯一，并作为刮削源平台代码的映射键。各数据源自己的平台编号放在映射表或常量里，不写进 Platform 的主列，以免一个字段同时表示五种编号体系。

Game 和 Rom 都有 `platformId`。一条 Release 的平台继承自它的 Game，不再单独存一份。把 Rom 关联到 Release 时，两边的平台必须相同。

## Game

Game 是某平台上的一部作品。

建议字段：`id`、`platformId`、`title`、`sortTitle`、`description`、`developer`、`publisher`、`releaseYear`、`userEditedFields`、时间戳。

`userEditedFields` 记录操作者改过的字段名。补缺写入前先看这张名单，名单里的字段保持原值。

外部编号（ScreenScraper 的游戏号、IGDB 的 id、REG-Vault 的 slug 等）单独放在来源映射里：`source` + `sourceId` + `gameId`。它们不是 Game 的固有属性，一个游戏可以同时对应多个来源。`GameSource` 还保存去除凭据后的原始资料 `rawPayload`、统一映射后的 `normalized` 和获取时间 `fetchedAt`。

删除 Game 时，若仍有 Release，默认拒绝删除。显式选择级联删除时，在同一事务内删除该游戏的全部 Release 及其媒体和整包链接；还可选择一并删除不再被其他游戏引用的 Rom。

## Release

Release 是 Game 下面的一次发行或变体。

建议字段：`id`、`gameId`、`title`、`region`、`variantType`、`baseReleaseId`、`language`、`revision`、`userEditedFields`、时间戳。

### region 与 variantType 正交

两个字段同时存在，各管一件事：

- `region` 是市场：`world`、`jp`、`us`、`eu`、`cn`、`kr`、`asia`、`other`。
- `variantType` 是性质：`original`、`revision`、`demo`、`prototype`、`translation`、`hack`、`sample`、`compilation`、`other`。

地区码不表示「是不是汉化」，变体类型也不表示「是不是日版」。中文翻译指向日版底本时：`region = cn`，`variantType = translation`，`baseReleaseId` 指向那个日版 Release。美版 1.1 修订：`region = us`，`variantType = revision`，`revision` 记版本号，`baseReleaseId` 指向同地区的 original。

词表放在 `packages/shared` 的常量里。出现词表外的值时先归入 `other` 并保留原始文本在备注，再考虑扩词表。

### baseReleaseId

`baseReleaseId` 指向同一部 Game 下的另一个 Release，表示「这个发行依据谁」。原版为空。

约束：

- 可空，空表示它自己就是底本。
- 不能指向自己。
- 必须和自己属于同一个 `gameId`。
- 沿该字段走出的链不能成环。
- 第一期界面只展示直接底本，不要求展开很长的链。

## Rom

Rom 是一个文件。字节可以留在扫描目录里，也可以仍是仓库内的旧副本，还可以暂时只有网盘链接。

建议字段：`id`、`platformId`、`fileName`、`size`、`crc32`、`md5`、`sha1`、`storageKey`、`notes`、时间戳。

身份用校验和，不用文件名。扫描或上传时计算三种校验和。游戏仓库根目录的 `roms.json` 按 MD5 记录 crc32、md5、sha1、大小、出现过的文件名，以及这份文件对应的单文件网盘链接。按 MD5 更新这份目录时，不要求仓库里已经有 ROM 文件。已有相同 MD5 且 SHA-1、大小一致则沿用目录条目。文件名可以改，改名不改变校验和。

扫描导入把文件留在用户指定的目录。仓库根目录的 `rom-paths.json` 按 MD5 记录多条绝对路径，每项包含 `path`、`fileName`，若来自 zip 则带 `archive: "zip"`，文件名用包内文件名。同一 MD5 下去重相同的路径和文件名。重扫保留仍存在的路径，去掉已经消失的路径。改游戏仓库目录时，`rom-paths.json` 与 `roms.json` 一起跟着新的仓库根目录走。

该平台已有相同 MD5 的 Rom 时，扫描只补路径和文件名，不新建记录。没有对应记录时，创建一条 `storageKey` 为空的 Rom，写入校验和与大小。重复扫描保持幂等。

扫描导入暂不把内容不同的 Rom 合并到同一部 Game。新登记的 Rom 各自保持未关联，扫描不新建 Game 或 Release，也不自动把 Rom 挂到已有发行；已有关联保持原样。同一部作品在不同地区可能使用完全不同的标题，例如 `Gekikame Ninja Den (Japan).nes` 和 `Teenage Mutant Ninja Turtles (USA).nes`，因此不按去掉括号标签后的文件名自动归组。自动归组需要 Rom 与作品之间的映射，映射方案尚未确定。按 MD5 对内容相同的文件去重仍然保留。

`hasFile` 为 true 的条件是：仓库里仍有该 `storageKey` 的文件，或 `rom-paths.json` 里至少有一条仍存在的路径。下载优先读仓库副本；没有仓库副本时，从索引里第一条仍存在的路径读取，zip 则按记录的包内文件名取出内容。

已经入库的仓库文件继续使用存储键 `roms/<MD5 前两位>/<MD5>/<MD5><原扩展名>`。上传复制仍可由服务端完成，已有相同 MD5 且 SHA-1 一致则复用字节和存储键。

没有本地文件、只有网盘链接的单文件，登记为外部 Rom：`storageKey` 为空，路径索引里也没有仍存在的文件，`hasFile` 为 false，校验和与大小可后补。单文件网盘链接挂在这条 Rom 上。整包链接仍挂在 Release 上，不为整包制造空的 Rom。未知大小记为 `0`，未知校验和保持空。

删除 Rom 时删除它的关联、它名下的媒体和它的单文件链接，并一并删除共用同一存储键、且没有关联发行、媒体和链接的重复 Rom。扫描得到、没有存储键的 Rom 只删除记录和路径索引，不删除用户原文件。没有存储键、也没有扫描路径的外部 Rom 只删除记录本身。仓库存储对象按存储键引用计数，归零才删除字节。

## ReleaseRom

关联表打破「一个发行夹着一组独占文件」的假设。

建议字段：`releaseId`、`romId`、`discNumber`、`sortOrder`。`(releaseId, romId)` 唯一。

- 一个 Release 对多个 Rom：多碟、主程序加数据碟。碟号写在关联上，因为同一个文件在不同发行里的碟号可能不同。
- 一个 Rom 对多个 Release：同一份转储被多个发行引用。
- 解除关联不删除 Rom。
- 关联双方平台必须一致，Rom 所属平台与 Release 的 Game 平台相同。

BIOS 不放进这条关联。需要 BIOS 才能启动是第二期的事。

## MediaAsset

媒体多态归属：`gameId`、`releaseId`、`romId` **恰有一个非空**。用归属类型加一个标识也可以表达同一约束，落地时二选一，约束内容不变。

建议字段：归属字段、`mediaType`、`region`（可空）、`source`、`storageKey`、`sourceUrl`、`width`、`height`、`status`、`checksum`、`crc32`、`md5`、`size`、`error`、`scrapeJobId`、时间戳。

`status` 取 `pending`、`stored`、`missing`、`failed`。`checksum` 保存文件的 SHA-1，`size` 是字节数。

`mediaType` 第一期词表：`cover`、`box_back`、`screenshot`、`title_screen`、`logo`、`fanart`、`disc`、`cartridge`、`manual`、`video`、`bezel`、`marquee`。

`source` 取值：`screenscraper`、`launchbox`、`regvault`、`hfsplay`、`igdb`、`upload`。手工上传用 `upload`。

`region` 为空表示来源没有区分地区。空值和具体地区是不同的键。

增量补缺的比对键是：

```
(ownerType, ownerId, mediaType, region, source)
```

`ownerType` 取 `game`、`release`、`rom`，`ownerId` 是那个非空归属的 id。已有这条键就不再下载。同一张图若来自另一个 `source`，键不同，可以并存。界面选择封面时按 [客户端界面](06-client-ui.md) 的回退顺序挑，不要求五个来源合成一张。

哪一类媒体应该挂在哪一层，见刮削文档里的归属规则。数据库只保证「恰有一个主人」，不代替那条规则做判断。

## CloudLink

网盘链接也是多态，但是只在 Rom 和 Release 之间二选一：`romId` 与 `releaseId` **恰有一个非空**。

- 单文件链接填写 `romId`。这条 Rom 可以已有扫描路径或仓库副本，也可以是还没有字节的外部 Rom。
- 整包链接填写 `releaseId`。这是整包的约定位置，不把整包拆成虚构的 Rom。

建议字段：`provider`、`url`、`password`、`isPrimary`、`note`、时间戳。`provider` 与提取码的统一规则见 [网盘信息](05-cloud-storage.md)。单文件链接在 `roms.json` 已有该 MD5 的目录条目时，还会写入该条目的 `cloudLinks`，不要求仓库里已有 ROM 副本。

同一主人下最多一条 `isPrimary = true`。新的主链接生效时，原主链接改为非主链接。

去重键：`(ownerType, ownerId, provider, normalizedUrl)`。`normalizedUrl` 去掉片段和末尾斜杠后比较，提取码不参与去重。同一地址不同提取码视为同一条，后来的提取码补进空的 `password`。

## 刮削运行记录

`ScrapeJob` 记录来源、范围、状态、进度、执行次数、恢复时间和结束时间。每个目标对应一条 `ScrapeItem`，保存匹配状态、候选、确认结果、`rawPayload` 和映射结果。`ScrapeLog` 保存任务日志。

`ScrapeSchedule` 保存定时计划：来源、范围、目标、`cron`、`timezone`、`enabled`、`lastRunAt` 和 `nextRunAt`。

`LaunchBoxGame` 是 LaunchBox 官方压缩包的本地索引，`LaunchBoxIndex` 记录压缩包标识、ETag、游戏数量和导入时间。

## 字段锁定与删除顺序

补缺可以写入的文本字段，在 Game 与 Release 上各有一份 `userEditedFields`。API 的 PATCH 一旦改了某个字段，就把字段名放进名单。刮削任务看到名单就跳过。清空字段是手工操作，清空后该字段仍留在名单里，自动任务不会把它填回来；操作者要恢复自动补缺时，从名单里去掉该字段。这个动作放在详情或刮削界面，M4 / M3 再定具体控件。

推荐的删除顺序：

1. 删除媒体或链接，只影响自身和对应字节。
2. 删除 Rom，去掉关联和单文件链接；存储按引用计数。
3. 删除 Release，去掉关联和整包链接，不删除仍被别处引用的 Rom。
4. 删除 Game，仅当下面已经没有 Release。级联删除会把第 3、4 步（可选第 2 步）放进同一事务。

## M1 要落成的内容

M1 把本文的实体、唯一约束、恰有一个非空、自引用和平台一致写成 Prisma 模型与迁移，并写入平台种子和一份覆盖多地区、同转储、汉化、改版与网盘链接的示例数据。媒体与链接的「恰有一个主人」用迁移里的原生 SQL `CHECK` 保证。M1 不实现 API，也不写刮削映射代码。若模型评审时发现词表需要增减，先改本文再改模型。

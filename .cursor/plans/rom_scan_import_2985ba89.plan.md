---
name: "ROM scan import"
overview: "把 ROM 导入从上传复制改为按用户指定目录扫描：文件留在原处，在仓库目录记录 MD5 与路径的一对多关系，并更新 roms.json、登记未关联 ROM。"
todos:
  - id: "docs-scan-import"
    content: "Update architecture, data model, API, UI, and cloud-storage docs for scan-based ROM import"
    status: pending
  - id: "path-index-catalog"
    content: "Add rom-paths.json and allow roms.json updates by MD5 without a warehouse ROM file"
    status: pending
  - id: "scan-api"
    content: "Persist romScanDirs, implement POST /api/roms/import-scan, and register unattached ROMs"
    status: pending
  - id: "serve-scanned-roms"
    content: "Resolve hasFile, download, filenames, missing-scan, delete, and cloud links via scanned paths"
    status: pending
  - id: "desktop-scan-ui"
    content: "Replace upload UI with scan, add scan directory settings, keep external ROM flow"
    status: pending
  - id: "scan-tests"
    content: "Add storage and scan-import tests for zip hashing, catalog merge, and in-place files"
    status: pending
isProject: false
---

# ROM 扫描导入

## 已确认

- 扫描时选择一个平台；新 MD5 登记为该平台下未关联的 ROM。
- 用扫描替换「上传 ROM」，文件不再复制进仓库 `roms/`。
- 「添加外部 ROM」保留。已入库的仓库内文件继续可下载。

## 目标行为

用户指定多个扫描目录。服务端递归扫描这些目录：普通文件直接计算校验和；`.zip` 先解到仓库 `.tmp`，对包内文件计算 MD5（规则与现有网盘试下载一致：只支持 zip，嵌套 zip 再解一层）。扫描结束后删除临时解压文件，用户目录里的 ROM 和 zip 都不移动、不删除。

每个 MD5 对应多个绝对路径。对照关系写入当前游戏仓库根目录（默认即 `apps/server/data/storage`），文件名为 `rom-paths.json`，与现有 `roms.json` 并列。仓库目录若在设置里改过，这两个文件仍跟着当前仓库根目录走。

`roms.json` 规则：

- MD5 不存在：追加 `crc32`、`md5`、`sha1`、`size`、`fileNames`。
- MD5 已存在但文件名未记录：把扫描到的文件名并入 `fileNames`。zip 内文件用包内文件名，不用 zip 文件名。
- MD5 相同但 SHA-1 或大小不同：跳过该文件，并在扫描结果里报告冲突。

数据库：

- 该平台已有相同 MD5 的 Rom：只补路径和文件名，不新建记录。
- 没有：创建一条 `storageKey` 为空的 Rom，写入校验和与大小。下载和「有本地文件」改为根据 `rom-paths.json` 中仍存在的路径判断，不再依赖仓库副本。
- 重复扫描保持幂等，避免每次扫描都多出一条未关联记录。

```mermaid
flowchart TD
  userScan[用户选择平台并开始扫描]
  walkDirs[递归遍历扫描目录]
  isZip{是 zip?}
  extractZip[解压到仓库临时目录]
  hashFile[计算 crc32 md5 sha1 size]
  writePaths[写入 rom-paths.json]
  catalog{roms.json 是否已有该 MD5}
  appendCatalog[追加目录条目]
  addName[补记 fileNames]
  dbRom{该平台是否已有该 MD5 的 Rom}
  createRom[新建未关联 Rom]
  done[返回扫描结果]

  userScan --> walkDirs --> isZip
  isZip -->|是| extractZip --> hashFile
  isZip -->|否| hashFile
  hashFile --> writePaths --> catalog
  catalog -->|否| appendCatalog --> dbRom
  catalog -->|是| addName --> dbRom
  dbRom -->|否| createRom --> done
  dbRom -->|是| done
```

## 存储与路径索引

在 [apps/server/src/modules/storage/local-storage.service.ts](apps/server/src/modules/storage/local-storage.service.ts) 增加 `rom-paths.json` 的读写，形状为：

```json
{
  "0123...abcd": [
    { "path": "D:\\\\Games\\\\FC\\\\mario.zip", "fileName": "mario.nes", "archive": "zip" },
    { "path": "D:\\\\Games\\\\FC\\\\mario.nes", "fileName": "mario.nes" }
  ]
}
```

同一 MD5 下去重相同 `path` + `fileName`。重扫时：仍存在的路径保留，已消失的路径从索引去掉。

`roms.json` 的写入目前要求仓库里已有 ROM 文件（`recordRomFileNames`、`writeRomCloudLinks` 都按 `storageKey` 且文件存在才写）。扫描入库后改为按 MD5 更新目录，即使没有仓库副本也可以追加条目、文件名和网盘链接。

已有仓库文件的读取路径保持不变，作为旧数据兼容。删除扫描得到的 Rom 时，只删记录和索引，不删用户原文件；仓库内旧文件仍按引用计数清理。

## 扫描与取文件 API

扫描目录保存在 [apps/server/src/modules/settings/settings.module.ts](apps/server/src/modules/settings/settings.module.ts) 的 `data/runtime-settings.json`，字段 `romScanDirs: string[]`。每个路径必须是已存在的绝对目录。

新增接口：

- `GET /api/settings` 同时返回 `romScanDirs`。
- `PATCH /api/settings` 可更新 `romScanDirs`。
- `POST /api/roms/import-scan`，请求 `{ platformId }`。使用已保存的扫描目录。响应包含扫描文件数、新建 Rom 数、补记文件名数、跳过/失败项。

现有 `POST /api/roms/scan` 继续用于「仓库里缺失的文件」检查，并扩展为：没有 `storageKey` 但 `rom-paths.json` 里有路径的 Rom，在全部路径都找不到时也列入缺失。

[apps/server/src/modules/rom/rom.module.ts](apps/server/src/modules/rom/rom.module.ts) 中这些行为改为：有仓库 `storageKey` 则读仓库；否则从 `rom-paths.json` 取第一条仍存在的路径。若该路径是 zip，按记录的包内文件名解压后输出。

- `hasFile`：仓库文件存在，或索引中至少有一条仍存在的路径。
- `GET /api/roms/:id/content` 与 `download-url`：按上面的规则取字节。
- 增删文件名：按 MD5 改 `roms.json`，扫描得到的 Rom 也可以操作。
- 列表里的 `fileNames`：即使没有 `storageKey`，只要有 MD5，也从 `roms.json` 读取。

[apps/server/src/modules/cloud-link/cloud-link-storage.service.ts](apps/server/src/modules/cloud-link/cloud-link-storage.service.ts) 在 Rom 已有目录条目时，把单文件网盘链接写回 `roms.json`，不再要求仓库副本。

zip 解压复用 [apps/server/src/modules/cloud-link/archive.ts](apps/server/src/modules/cloud-link/archive.ts)。损坏 zip、rar、7z 记入扫描失败项，不中断整次扫描。跳过 `__MACOSX`、`.DS_Store`、`Thumbs.db`。

`POST /api/roms` 上传复制可以留在服务端，桌面端不再提供入口。

## 桌面端

- [apps/desktop/src/views/Library/LibraryView.vue](apps/desktop/src/views/Library/LibraryView.vue)：「上传 ROM」改为「扫描 ROM」。对话框选择平台；未配置扫描目录时提示去设置。扫描完成后按现有流程，可把新建的未关联 ROM 挂到发行，或留在「未关联的 ROM」。
- [apps/desktop/src/views/GameDetail/GameDetailView.vue](apps/desktop/src/views/GameDetail/GameDetailView.vue)：关联对话框去掉「上传新 ROM」，只保留关联已有 ROM。
- [apps/desktop/src/views/Settings/SettingsView.vue](apps/desktop/src/views/Settings/SettingsView.vue)：增加扫描目录列表，可添加多条绝对路径并保存。桌面端继续手填路径（当前 Tauri 侧没有系统目录选择器）。
- [apps/desktop/src/components/MissingRoms.vue](apps/desktop/src/components/MissingRoms.vue)：文案改为同时覆盖仓库文件和扫描路径。
- 外部 ROM、下载按钮、未关联列表继续用 `hasFile`；扫描到的 Rom 在路径仍存在时应能下载。

## 文档与测试

按仓库约定先改文档再改代码：

- [docs/01-architecture.md](docs/01-architecture.md)
- [docs/02-data-model.md](docs/02-data-model.md)
- [docs/03-api.md](docs/03-api.md)
- [docs/06-client-ui.md](docs/06-client-ui.md)
- [docs/05-cloud-storage.md](docs/05-cloud-storage.md) 中「有仓库内文件才写 roms.json 网盘链接」的条件

测试补在 [apps/server/src/modules/storage/storage.test.ts](apps/server/src/modules/storage/storage.test.ts)，并增加扫描导入测试：zip 解压后按内层 MD5 建索引、`roms.json` 追加与补文件名、不复制用户文件、同平台同 MD5 不重复建 Rom、下载从原路径或 zip 内文件读出。

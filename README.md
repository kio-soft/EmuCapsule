# 时光游戏仓

时光游戏仓（emucapsule）是一套复古游戏仓库管理应用。ROM 与元数据放在服务端，桌面客户端按需下载。使用方式接近 simUI-pulsar 这类库管理器：整理已有的游戏文件、补齐封面和简介、记下网盘位置，而不是在本机散落一堆目录。

当前仓库只有目录骨架和设计文档。依赖、数据库模型、接口和界面都还没有接入。

## 核心特性

第一期做四件事：

- **仓库管理**：以「游戏 → 发行 → ROM 文件」三级组织藏品。同一文件可以属于多个发行，一个发行也可以包含多份文件。
- **元数据刮削**：从多个数据源补齐简介、地区信息和封面。只填空缺，保留已经手工改过的内容。
- **网盘信息**：为单个 ROM 或整包发行记下网盘链接和提取码，并标出主链接。
- **客户端下载**：桌面端按需把服务端已有的文件拉到本机，并用校验和确认完整性。

模拟器的安装、配置和启动放在第二期。

## 技术栈

| 位置 | 选型 |
| --- | --- |
| 客户端 | Tauri 2、Vue 3、TypeScript、Vite、Pinia、Naive UI |
| 服务端 | NestJS、TypeScript、Prisma、PostgreSQL、Redis、BullMQ |
| 存储 | `StorageService` 抽象。默认本地目录，预留 S3 / MinIO |
| 仓库 | pnpm workspace，`apps/*` 与 `packages/*` |

这些选型写在文档里，本阶段不安装依赖，也不生成工程配置。

## 目录结构

```
emucapsule/
├── README.md
├── LICENSE
├── .gitignore
├── .env.example
├── pnpm-workspace.yaml
├── package.json
├── docs/                      设计文档
├── apps/
│   ├── server/                NestJS 服务端
│   └── desktop/               Tauri + Vue 客户端
└── packages/
    └── shared/                双方共用的类型与常量
```

`apps/server/src/modules` 按资源拆开：`system`、`game`、`release`、`rom`、`media`、`cloud-link`、`scrape`、`download`、`storage`。客户端页面目录对应仓库、详情、刮削、下载和设置。占位文件只有一行注释。

## 快速开始

下面的步骤是后续里程碑的预期入口，现在执行不会得到可运行的应用。

1. 安装 Node.js 20+、pnpm 9+，以及第二期之前才会用到的 Rust 工具链；另备 PostgreSQL 与 Redis。
2. 复制 `.env.example` 为 `.env`，填上数据库、Redis 和已申请到的刮削凭据。
3. 在仓库根目录执行 `pnpm install`。
4. 执行 `pnpm dev` 同时启动服务端和桌面端。

根目录 `package.json` 里的 `dev`、`build`、`lint`、`test` 目前只是占位脚本。

## 里程碑概览

| 里程碑 | 目标 |
| --- | --- |
| M1 | 脚手架与数据模型 |
| M2 | 服务端 API 与存储 |
| M3 | 刮削与增量补缺 |
| M4 | 客户端仓库与详情 |
| M5 | 下载队列与设置 |
| 第二期 | 模拟器管理与启动 |

每个里程碑的验收标准见 [docs/07-roadmap.md](docs/07-roadmap.md)。

## 文档

- [项目概览](docs/00-overview.md)
- [架构](docs/01-architecture.md)
- [数据模型](docs/02-data-model.md)
- [HTTP API](docs/03-api.md)
- [元数据刮削](docs/04-scraping.md)
- [网盘信息](docs/05-cloud-storage.md)
- [客户端界面](docs/06-client-ui.md)
- [路线图](docs/07-roadmap.md)
- [协作约定](docs/08-conventions.md)

## 许可证

本项目采用 [MIT License](LICENSE)。各刮削源的数据仍受其自身服务条款约束，不因本仓库的许可证而改变。

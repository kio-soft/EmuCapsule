# 时光游戏仓

时光游戏仓（emucapsule）是一套复古游戏仓库管理应用。ROM 与元数据放在服务端，桌面客户端按需下载。使用方式接近 simUI-pulsar 这类库管理器：整理已有的游戏文件、补齐封面和简介、记下网盘位置，而不是在本机散落一堆目录。

当前进度是 M4：服务端提供仓库管理、文件上传下载、网盘链接和元数据刮削接口，文件保存在本地存储中；客户端可以浏览游戏、查看详情、管理刮削任务和修改本机设置。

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
| 客户端 | Tauri 2、Vue 3、TypeScript、Vite、Pinia |
| 服务端 | NestJS、TypeScript、Prisma、PostgreSQL |
| 存储 | `StorageService` 抽象。默认本地目录，预留 S3 / MinIO |
| 仓库 | pnpm workspace，`apps/*` 与 `packages/*` |

服务端使用本地存储驱动，并把刮削任务写入 Redis 队列。客户端使用自建 Vue 组件和统一的深色中文界面。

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

## 快速开始

1. 安装 Node.js 20+、pnpm 9+、Rust 工具链（打开桌面窗口需要），以及 PostgreSQL。
2. 创建数据库，例如：

```sql
CREATE USER emucapsule WITH PASSWORD 'emucapsule';
CREATE DATABASE emucapsule OWNER emucapsule;
```

3. 复制环境变量模板，并按本机情况修改 `DATABASE_URL`、`REDIS_URL`，同时填写 `AUTH_USERNAME`、`AUTH_PASSWORD` 和 `AUTH_TOKEN_SECRET`：

```powershell
Copy-Item .env.example .env
Copy-Item apps/server/.env.example apps/server/.env
```

4. 在仓库根目录安装依赖：

```powershell
pnpm install
```

5. 在空库上执行迁移并写入种子：

```powershell
pnpm db:migrate
pnpm db:seed
```

6. 同时启动服务端和桌面端：

```powershell
pnpm dev
```

服务端监听 `http://127.0.0.1:3000`。健康检查是 `GET http://127.0.0.1:3000/api/health`。客户端侧栏底部会显示这次检查的结果。

没有 Rust 时，可以只启动界面，用浏览器打开 `http://127.0.0.1:1420`：

```powershell
pnpm --filter @emucapsule/server dev
pnpm --filter @emucapsule/desktop dev:vite
```

游戏仓库会读取 `config/catalogs/` 下的 CSV 清单。`config/catalogs/fc.csv` 是 FC 平台清单；修改后刷新游戏仓库即可生效。进入游戏详情，可以在对应发行下上传 ROM 或添加网盘链接。格式见 [游戏清单配置](docs/02-data-model.md#游戏清单配置)。

种子数据是一部虚构作品「星海传说」，覆盖日版与美版、美版与欧版共用同一转储、全球版多语言 ROM、汉化版、改版，以及百度网盘（带提取码）和 115 网盘链接。这些记录没有附带 ROM 字节。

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

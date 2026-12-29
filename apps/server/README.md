# @emucapsule/server

时光游戏舱的服务端。M3 提供登录、平台、游戏、发行、ROM、媒体、网盘链接、下载登记和元数据刮削接口，文件通过 `StorageService` 保存在本地目录。

## 启动

在仓库根目录复制 `.env.example` 为 `.env`，或把 `apps/server/.env.example` 复制为 `apps/server/.env`。服务端先读本目录的 `.env`，再读仓库根目录的 `.env`。登录前需要配置 `AUTH_USERNAME`、`AUTH_PASSWORD` 和 `AUTH_TOKEN_SECRET`。

```powershell
pnpm --filter @emucapsule/server prisma:migrate
pnpm --filter @emucapsule/server db:seed
pnpm --filter @emucapsule/server dev
```

健康检查：`GET /api/health`。数据库、Redis 和存储目录都可用时返回 `status: "ok"`，否则返回 503，并在 `checks` 中指出不可用的项目。

数据模型见 [docs/02-data-model.md](../../docs/02-data-model.md)。业务接口见 [docs/03-api.md](../../docs/03-api.md)。

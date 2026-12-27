# @emucapsule/desktop

时光游戏仓的桌面客户端，提供游戏仓库（`/`）、游戏详情（`/games/:id`）、刮削管理（`/scrape`）、设置（`/settings`）和登录（`/login`）。下载队列（`/downloads`）留待 M5。

## 启动

先让服务端在 `http://127.0.0.1:3000` 监听。默认请求地址写在代码里；若要改，复制 `.env.example` 为 `.env` 并设置 `VITE_API_BASE`，或在设置页保存服务端地址。设置页保存的地址优先。

```powershell
pnpm --filter @emucapsule/desktop dev
```

只开界面、不编译 Tauri 时：

```powershell
pnpm --filter @emucapsule/desktop dev:vite
```

然后用浏览器打开 `http://127.0.0.1:1420`。交互约定见 [docs/06-client-ui.md](../../docs/06-client-ui.md)。

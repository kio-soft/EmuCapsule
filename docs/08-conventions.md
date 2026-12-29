# 协作约定

界面用中文，代码里的名字用英文。文档描述行为，实现和文档不一致时，先改文档再改代码。M3 已经接入服务端业务接口、本地存储和元数据刮削。

## 命名

- 按钮、标题、空状态、错误提示、枚举的显示名用中文。
- 文件名、目录、类型、函数、JSON 字段、数据库列、路由、环境变量用英文。
- 类型与类用 PascalCase：`Game`、`MediaAsset`、`StorageService`。
- 变量、字段、函数用 camelCase：`baseReleaseId`、`variantType`。
- 路由和目录用 kebab-case：`/api/cloud-links`、`cloud-link`。
- 常量枚举的值用小写英文：`translation`、`screenscraper`、`ctfile`。
- 数据库表名用 PascalCase 单数或 Prisma 的默认模型名，与文档实体同名，不另造缩写。
- 不把中文放进标识符，也不把 `region` 编码进 `variantType` 的取值里。

共享枚举只定义一次，放在 `packages/shared/src/constants`。服务端校验和客户端显示都引用它。

## TypeScript

- `apps/server`、`apps/desktop`、`packages/shared` 都开启严格模式，包括 `strict` 与未使用局部变量检查。
- 公共函数有明确的参数和返回类型。适配器的输入输出使用共享类型，不用 `any` 传递刮削结果。
- 外部 HTTP 响应先收成未知结构，再在适配器边界转换成规范化类型。
- 环境变量在服务端启动时集中读取。业务代码不散落 `process.env`。
- 第一期生成的客户端不直接引用 Prisma 类型。跨进程的形状以 `packages/shared` 为准，由服务端在边界上转换。

## 分支与提交

- `main` 保持可安装。未完成的里程碑放在分支上。
- 分支名：`feat/`、`fix/`、`docs/`、`chore/` 加短英文说明，例如 `feat/game-release-model`。
- 提交说明用约定式前缀：`feat`、`fix`、`docs`、`refactor`、`test`、`chore`。标题用英文短句，正文可以用中文解释原因。
- 一次提交只做一类变更。数据模型变更必须连同 `docs/02-data-model.md` 一起提交。
- 不把 `.env`、密钥、ROM 和刮削来的媒体样本提交进仓库。

## 错误响应

失败时 HTTP 状态表达类别，响应体形状固定：

```json
{
  "error": {
    "code": "GAME_NOT_FOUND",
    "message": "找不到这个游戏",
    "details": {}
  }
}
```

- `code`：大写蛇形，稳定，供客户端分支。
- `message`：中文，可以直接展示。
- `details`：可选的字段级说明，例如校验失败时的字段名。没有补充信息时为 `{}`。

常用状态：

| 状态 | 场景 |
| --- | --- |
| 400 | 缺少必填查询或请求体不完整 |
| 401 | 未登录或令牌无效 |
| 404 | 资源不存在 |
| 409 | 状态冲突，如游戏下仍有发行、来源未配置 |
| 413 | 上传文件或请求体超过限制 |
| 416 | 下载范围无法满足 |
| 422 | 字段合法但违反模型约束，如平台不一致、地区不在词表 |
| 501 | 预留能力，目前是网盘转存 |
| 503 | 数据库、队列或必要配置暂时不可用 |

成功列表与成功资源不使用 `error` 字段。字段校验失败时，`details` 以字段名为键说明原因。服务器内部错误不向客户端返回堆栈。健康检查失败时保留自身的检查报告，用 `503` 表示。

## 分页

列表请求：

| 查询参数 | 含义 | 默认 |
| --- | --- | --- |
| `page` | 页码，从 1 开始 | 1 |
| `pageSize` | 每页条数 | 20 |

`pageSize` 上限 100。小于 1、非整数或 `pageSize` 超过 100 时返回 `400`，错误码 `PAGINATION_INVALID`。

列表搜索统一使用 `q`，匹配时忽略大小写。不同筛选条件同时出现时取交集。列表不接受未定义的查询参数，返回 `400`，错误码 `VALIDATION_FAILED`。

列表响应：

```json
{
  "data": [],
  "meta": {
    "page": 1,
    "pageSize": 20,
    "total": 0
  }
}
```

`total` 是过滤之后的总条数。空结果返回 `data: []` 且 `total: 0`，状态仍是 200。

单资源直接返回对象，不包 `data`。创建返回 201 和对象。删除返回 204 和无体。

## 目录职责

| 路径 | 放什么 | 不放什么 |
| --- | --- | --- |
| `apps/server/src/modules/game` 等 | 该资源的 HTTP、校验和数据库访问 | 界面组件、别的资源的表 |
| `apps/server/src/modules/storage` | 字节的读写与校验和 | 游戏字段的业务判断 |
| `apps/server/src/modules/settings` | 游戏仓库目录的读取、迁移和保存 | 下载队列的本机目录 |
| `apps/server/src/modules/scrape` | 任务、映射、适配器调度 | 某个来源的私有 HTTP 细节可以放在该模块的适配器目录，但不泄漏到来源之外 |
| `apps/desktop/src/views` | 页面 | 直接拼数据库 |
| `apps/desktop/src/api` | 请求 `/api` 的函数 | 刮削映射规则 |
| `apps/desktop/src/stores` | 本机界面状态与下载队列 | 服务端权威数据的第二份拷贝逻辑 |
| `packages/shared` | 类型与常量 | 网络、文件、Vue 组件 |
| `docs` | 行为与边界 | 实现代码 |

新增资源时，先在本文和 API 文档补一行，再在 `modules` 下建目录。不把临时脚本放进 `src/modules`。

## 文档

- 文档用中文完整句子。路径、字段和枚举保持英文，并用反引号标出。
- 改行为时改对应的 `docs/0x-*.md`，不另写一份会过期的副本。
- 路线图里的验收标准是里程碑的完成定义。提前做后面里程碑的功能时，先移动路线图上的句子，避免验收口径分叉。

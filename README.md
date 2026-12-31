# 悉地（Siddhi）

团队可以不开启 AI，自己完成需求澄清、实现、验证和验收；也可以逐步把任务委托给 AI，保留修改和最终确认的权利。

[项目计划与验收标准](docs/plans/SIDDHI_PROJECT_PLAN.md) 定义产品目标。当前仓库只提供 Web 和 API 的运行入口，尚未实现 M1 业务流程。

## 本地开发

使用 Linux x86_64（glibc 2.36+、util-linux 的 `/usr/bin/setpriv`）、Node.js 26 和 pnpm 12.10.1。以非 root 用户在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm pg:install
pnpm dev
```

访问 <http://127.0.0.1:5174>。Vite 代理 `/api` 到本机 API 服务。`/api/health` 仅表示进程存活；`/api/ready` 在服务可用时返回 200，不可用时返回 503。

首次执行 `pnpm pg:install` 会校验并解包 PostgreSQL 19 到 `.runtime/`。无需另装数据库。服务使用私有 Unix Socket，不监听数据库 TCP 端口。默认数据路径为 `~/.local/share/siddhi`，也可以用 `SIDDHI_DATA` 指定当前用户独占的空目录（权限 0700）。请勿指定已有 PostgreSQL 目录。遇到未知目录或安装标识不符时服务不会重建数据。

## 检查与运行构建版本

```sh
pnpm check
pnpm build
pnpm test:unit
pnpm test:integration
pnpm test:pg
pnpm exec playwright install chromium
pnpm test:e2e
pnpm start
```

`pnpm check` 检查类型、代码质量和格式。`pnpm build` 构建 Web；`pnpm start` 用 Node.js 直接运行 TypeScript 服务，在 <http://127.0.0.1:3080> 同源提供页面和 API。可用 `HOST` 和 `PORT` 修改服务监听地址与端口。

## 核对模型连接（可选）

核心工作台不启动模型请求。管理员可以独立运行 `pnpm models:list`，只对 OpenAI 兼容基地址发起一次只读的 `GET /models`，不发送文档、不生成内容、不跟随重定向。这不是模型运行或计费授权。

通过宿主的私有环境设置 `SIDDHI_MODEL_URL`（例如 `https://models.example/v1`）和 `SIDDHI_MODEL_KEY`。密钥不要写进命令参数、版本库或浏览器。使用明文 HTTP 时必须另设 `SIDDHI_MODEL_HTTP_ORIGIN` 为确切来源，例如地址 `http://127.0.0.1:8080/v1` 对应 `http://127.0.0.1:8080`。不接受通配符。HTTP 会暴露传输中的密钥和内容，只在已确认的可信网络使用；优先选用 HTTPS。

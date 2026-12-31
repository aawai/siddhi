# 悉地（Siddhi）

团队可以不开启 AI，自己完成需求澄清、实现、验证和验收；也可以逐步把任务委托给 AI，保留修改和最终确认的权利。

[项目计划与验收标准](docs/plans/SIDDHI_PROJECT_PLAN.md) 定义产品目标。当前仓库只提供 Web 和 API 的运行入口，尚未实现 M1 业务流程。

## 本地开发

使用 Node.js 26 和 pnpm 12.10.1。在仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm dev
```

访问 <http://127.0.0.1:5174>。Vite 代理 `/api` 到本机 API 服务。`/api/health` 仅表示进程存活；`/api/ready` 在服务可用时返回 200，不可用时返回 503。

## 检查与运行构建版本

```sh
pnpm check
pnpm build
pnpm test:unit
pnpm exec playwright install chromium
pnpm test:e2e
pnpm start
```

`pnpm check` 检查类型、代码质量和格式。`pnpm build` 构建 Web；`pnpm start` 用 Node.js 直接运行 TypeScript 服务，在 <http://127.0.0.1:3080> 同源提供页面和 API。可用 `HOST` 和 `PORT` 修改服务监听地址与端口。

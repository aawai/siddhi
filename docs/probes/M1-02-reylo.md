# M1-02 · PostgreSQL 19 与 Reylo 探针

Linux x86_64、非特权用户、Node 26.11.1、tsrs 7.1.0、oxlint 1.99.0、Reylo 0.13.0、纯 JS pg 8.23.1。使用 [theseus-rs PostgreSQL 19.0.0](https://github.com/theseus-rs/postgresql-binaries/releases/tag/19.0.0) 的独立临时 Unix Socket，不读取业务库。安装器固定压缩包和 SPDX 的 SHA-256，保留并核对 LICENSE、COPYRIGHT 与清单内文件；可设置 `SIDDHI_PG_ARCHIVE_DIR` 从本地同名压缩包和 .spdx.json 安装。

| 检验     | 实测                                                                                                                  |
| -------- | --------------------------------------------------------------------------------------------------------------------- |
| 在线类型 | 在空库生成并应用安装元数据迁移，`tsrs --noEmit --runExternalCode` 通过，查询的 pg_major 可赋给 number，单行可能为空。 |
| 静态检查 | `oxlint probe.test.ts` 接受 ESM 的相对 .sql 导入。                                                                    |
| Node     | `node --import reylo/register --test probe.test.ts` 在第二个空库执行一例，通过。                                      |
| 离线     | 停止分析库，清空 DATABASE_URL，设置 REYLO_OFFLINE=1，文件入口加载查询和类型检查均退出 0。                             |
| 迁移     | `migrate(pool)` 在空库首次返回 20261231123712_installation.sql，再调用返回空数组，读回 19、代次 1、非安全模式。       |

**采信 Reylo，不回退。** [版本文档](https://reylo.dev/docs/deployment#offline-builds) 规定无 URL 时按 SQL 与引擎指纹回退到 `reylo/.cache/queries/`，不能假定环境变量本身会禁止联网。仓库只保留 `.reylo/queries/` 中经过核对的无凭据查询类型快照，启动前恢复到工具目录并移除外部连接配置。离线检查不能发现数据库漂移；需再对临时实时库执行在线检查。使用 .ts 文件运行 Node；探针中的 `--input-type=module -e` 内联加载未在 12 秒内返回，不作为入口。

复现：安装锁定依赖后运行 `pnpm pg:install`、`pnpm check`、`pnpm test:integration` 和 `pnpm test:pg`。集成用例在新建私有实例执行迁移、应用同一 SQL、核对事务隔离和重复部署并运行在线编译，进程用例独立验证不接管现有数据库。此记录只覆盖工具链，不代表 S17 全平台或真人验收。

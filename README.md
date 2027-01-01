# 悉地（Siddhi）

团队可以不开启 AI，自己完成需求澄清、实现、验证和验收；也可以逐步把任务委托给 AI，保留修改和最终确认的权利。

[项目计划与验收标准](docs/plans/SIDDHI_PROJECT_PLAN.md) 定义产品目标。当前 Linux 版支持团队文档、批量澄清与复核、看板、交接和按条件会签交付。无需模型或执行节点。见 [M1 个人与交付](docs/acceptance/m1/README.md) 和 [M2 团队工作](docs/acceptance/m2/README.md) 的实测记录；开发验收以隔离身份实测和独立复核为准，不改变产品内的签署权限。

## 离线安装与 Windows 部署

Linux x64、Linux arm64（均需 glibc 2.36+、`/usr/bin/setpriv`）与 macOS arm64 分别使用对应的 `siddhi-平台.tar.gz`。发行包自带固定的 Node 26、PostgreSQL 19 和界面，不需要 Docker。先核对可信来源提供的 SHA-256，解压到只有本人能修改的空目录。进入 `siddhi`，用普通账号执行 `./verify` 和 `./start`，访问 <http://127.0.0.1:3080>。数据与程序分开，先设置 `SIDDHI_DATA` 指向安装目录以外的绝对路径。关闭浏览器不等于停服。前台按 Ctrl+C 并等待退出；自启动用 `./service install`，其余命令见包内 `使用说明.txt`。从源码制作本机包：完成下节依赖安装、`pnpm pg:install` 和 `pnpm build` 后执行 `node scripts/release/package.ts "$PWD/dist"`。

Windows x64 使用 Docker Compose v2、WSL2 和 Linux 容器，不是原生离线包。把核准的 `siddhi-linux-x64.tar.gz` 及同源 `.sha256` 文件放到 [deploy/windows](deploy/windows/)，先独立核对摘要。首次在此目录用 PowerShell 运行 `.\initialize.ps1`，按提示设置管理员账号和 10～256 字口令。初始化通过停服控制台进行，容器网桥无权创建首个账号。首次构建需联网；浏览器仅访问 <http://127.0.0.1:3080>。以后使用 `docker compose up -d` 和 `docker compose down`，查看状态用 `docker compose logs siddhi`。数据在命名卷；不要加 `--volumes` 或删除卷。不要把本地 HTTP 映射开放到局域网。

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

`pnpm check` 检查类型、代码质量和格式。`pnpm build` 构建 Web；`pnpm start` 用 Node.js 直接运行 TypeScript 服务，在 <http://127.0.0.1:3080> 同源提供页面和 API。可用 `PORT` 修改端口。

## 本机账号与团队访问

先保持默认回环监听，在安装机的浏览器创建本机所有者。每位用户都有独立的个人空间。点“新建团队”，再通过项目栏的加号创建私有或共享项目。“邀请成员”可以仅加入团队或同时授予私有项目权限；把 24 小时内有效的一次性链接私下交给成员，由成员设置自己的新口令。邀请链接相当于临时凭据，勿发到公开渠道。成员可从空间选择器切换团队。在“空间设置”管理项目访问；本机所有者停用自己团队的成员会使该账号在整个安装中退出。

对外共享前请先完成本机设置，再重新启动。推荐让服务只监听回环地址，由 HTTPS 反向代理转发，设置 `SIDDHI_ORIGIN=https://siddhi.example`，代理保留原始 Host。此时会话 Cookie 强制 Secure，浏览器发送的来源须与配置一致。若必须在可信局域网使用明文 HTTP，显式设置 `HOST=0.0.0.0`、`SIDDHI_ORIGIN=http://siddhi.lan:3080`、`SIDDHI_ALLOW_HTTP=1`；使用这个确切地址访问，口令及正文在链路上不受加密保护。开发代理仅用于本机，不是部署入口。

## 日常工作

第一次保存文档时明确选择共享范围。随后可编辑表格、代码或 Markdown，上传图片和附件；保存遇到断线先核对原操作，不确定时保留草稿。其他人改过同一版本时先比较，再决定是否恢复。附件默认空间限额 5 GiB，未完成上传也会预留空间；遇到断线可选择原文件续传。

从文档选区提问，或导入 Searcher 的个人导出 ZIP、spec-clarify 的审核 JSON。导入保留原编号和历史，不会把旧标记变成团队决定或验收。可在复核队列逐条处理，也可勾选一批后分别核对回执。版本冲突只需重看受影响的行。项目或空间导出包可离线核对历史、附件和校验清单。

列表和看板共用状态。归档不等于取消；换人时交接进度、阻塞和下一步，不转移私有草稿或原签署权限。外观可在本机选择 Searcher 标准或 spec-clarify 工作台，按 Alt+Shift+T 切换风格。

## 人工 Git 与运行边界

宿主用 `SIDDHI_GIT_REPOSITORIES` 明列可读取的仓库（JSON 字符串数组，精确的 HTTPS 地址或受信任的本机裸仓库绝对路径）。不要把凭据放在地址里。标准事项的 Git 面板可按远程引用检出，选定允许和禁止的路径，下载补丁或核对候选提交及其 PR、CI 记录。人工登记不代表远端已验证；更换提交后须重新核验。

在空间设置登记能力版本、签发限定项目的节点凭据、设置空间及项目支出上限。停用的版本不可改名覆盖。凭据只显示一次。普通行动不调用模型；在事项中查看范围、依赖、进度与检查点。接回立即撤销写入，不等于对方已经停止，须按原操作核对仍在执行的动作和未知订单。推送、建 PR 等高影响动作分别审批。

托管隔离检查另需 Linux 非特权用户、`/usr/bin/bwrap`（支持禁用嵌套用户命名空间）、`prlimit`、用户命名空间与 seccomp。需为服务账号设置内存和磁盘限额。隔离不成立时不运行受托代码，人工工作不受影响。见 [M3 分项实测](docs/acceptance/m3/README.md)。

## 托管修订与私有节点

托管修订先登记「站内 Git 补丁」能力，在服务进程用 `SIDDHI_OMP_BINARY` 和 / 或 `SIDDHI_CODEX_BINARY` 指向受信任的 Linux 原生可执行文件（绝对路径，不接受脚本、符号链接或组内可写文件）。配置并放行提供文本、工具调用和已知上下文上限的免费 OpenAI 兼容模型。omp 使用 Chat Completions，Codex 使用 Responses；两者均需流式工具调用、终态及用量。执行器看不到宿主账号或真实密钥。服务端不自动安装 CLI、不连接本机已有会话。

已生效且已指派的标准事项，由负责人在「Git 工作区」检出，再到「行动与运行」选「托管代码修订」。只授权可发给模型的文本文件（总计 ≤ 256 KiB），确认任务、停止条件、费用和路径；只读文件需逐个指定。一次模型审批覆盖该运行内限定次数的免费请求，每次仍核验权限、代次和额度。文件写入分开核对；完整确认问题最多 10,000 字符，只有明确答复“批准”才会执行。候选 SHA 与通过验证、交付或合并是不同事实。中断后只能下载经范围校验的差异，不能自动续跑或替代人工编辑。

默认只交补丁。要推送并建 PR，先在 GitHub 或兼容 Gitea 的受信 HTTPS 服务端保护 `refs/heads/siddhi/*`，确保只能创建、不能更新或删除候选分支。仅在保护已经生效时，才为读取白名单内的同一仓库配置 `SIDDHI_GIT_PUBLICATIONS`（JSON 数组，每项含 `repository`、`username`、`tokenFile`、`immutableCandidates: true`）。令牌只放在归服务账号所有的 0600 普通文件中，文件路径须为绝对路径。可用 `SIDDHI_GIT_CA_FILE` 指定自托管 CA。推送、建 PR 分别核对基线与实际提交、分别申请授权；远端接口不能原子锁住目标分支，回执不明或返回版本偏移时须人工核对，不重复发起，不自动合并。

外部节点用独立 0600 凭据文件（JSON 对象，含 `origin` 和 `token`），由节点主动连接 HTTPS 或同机回环地址。执行 `node scripts/private-node/cli.ts --help` 查看领取、续租、查询、答复后继续、断点传输、提交和回执命令。请求由标准输入读取，不把凭据写入命令行或仓库。连接中断停止工作；节点不能代签。REST 与受限 MCP 见[执行契约](docs/contracts/M3-execution.md)。

## 委托、复核和发布

空间、项目、事项分别限定最高委托级别，下层不能抬高上限。L0 只人工；L1 逐份确认写入；L2 可用同一基线做影子对照，影子无权写入正式版本。L3 固定文件、规则和修正次数，L4 再核对工作清单、约定和决定，经自检后最多送到待验收。较高等级仍需模型和每次运行的独立授权，均不能代签、推送或发布。范围外动作在“待答复”停下，答复不扩大本次权限。

退回或重新修订可限制正文行范围，其他文字、引用、附件和 Git 版本冻结；扩大范围要单独确认并写明理由。独立验证人核对证据，必要验收人逐一签署。仅约定预先允许的质量条件可由指定风险承担人登记有截止时间的例外。若约定终点为发布，签署后须另行授权，在外部实施后登记回执。结果未知先核对，失败不算交付，查看版本时分清最新、最近认可、实际交付和发布。

## 模型连接与关闭 AI（可选）

在空间设置中先保存服务商，再手填模型 ID 或显式刷新清单。支持 OpenAI 兼容与 Anthropic 的 HTTP、HTTPS 接口。基础地址填写包含 API 前缀的地址，例如 `https://models.example/v1`。设置和打开文档不会探测模型。空间默认关闭 AI；启用开关不是运行授权。模型能力不从名称推测，未知价格不按免费处理。只在服务商确认零费用时将输入和输出单价均明确填为 0。

公网 HTTPS 正常核验证书。公网 HTTP、内网和回环服务另需本机所有者为该空间、精确来源、网络类别及用途逐项放行。清单、连通性检查、生成互不授权。HTTP 会暴露密钥和内容，需再次确认；换源须重新核对地址与凭据。与站点的 `SIDDHI_ALLOW_HTTP` 无关。密钥只写不回显，默认独立保存在数据根的 `master.key` 是加密主密钥而非服务商密钥，请按 0600 单独保管，不要打进备份或仓库。主密钥缺失时重新授权，不影响人工工作。

关闭 AI 会撤销旧代次，拦截待发请求并中断在途流。上游已经接收的工作可能仍计费；通过出口回执和原单核对，不能据本地断开判定免费。重开不补发旧队列。已移除直连清单命令，清单和探测也走同一开关及来源核验。

## 备份与恢复（Linux）

本机所有者可在空间设置的“实例备份”查看最近一次校验结果、调整间隔或立即安排一次备份。默认每天一次，覆盖全部空间的正文和已完成附件，失败时保留上一份有效副本。定时任务不需要停服务。

手动备份与恢复前，管理员先停服务，让下列命令独占同一个 `SIDDHI_DATA`。本机备份不防整盘损坏。请另存整个备份目录与校验清单，单独保管宿主凭据，勿上传至版本库。恢复只接受本安装的有效备份，不把未核验的外来 SQL 导入正式库。

1. `pnpm admin backup` 导出后在隔离实例完成试恢复，成功才返回备份 ID、时间与校验值；失败不会替换上一份副本。运行待应用迁移前，服务先做备份并用隔离库验证，任一步失败均不更新正式库。
2. 管理命令不初始化或迁移正式库，升级失败后仍可从旧备份恢复。`pnpm admin verify <备份ID>` 在临时 PG 实例导入、核验安装归属及版本，显示文档、候选和签署数。确认恢复点后执行 `pnpm admin restore <备份ID> --confirm`。旧库以只读的 `pgdata.before-<新代次>` 保留；不得与新库同时启动。切换中断后用相同数据根重启，服务继续切换或拒绝写入，不会回放旧队列。
3. 恢复后默认安全模式，业务返回 503。如恢复点选错，仍可在停服后用宿主管理命令核对并改选另一份备份，新代次仍需复核。`pnpm admin recovery-token` 在数据根写入权限 0600 的一次性文件（15 分钟有效）。`pnpm admin review` 查看账号、角色、项目授权与恢复时间差；对照保留资料核实之前的停用和撤权，不能确认的不要列入批准范围。
4. 在受保护的本地文件中填写本次恢复的代次、备份 ID 和逐项复核通过的三份清单，格式为 `{"generation":2,"backupId":"备份 UUID","userIds":["账号 UUID"],"memberships":[{"workspaceId":"空间 UUID","userId":"账号 UUID","role":"owner"}],"projects":[{"projectId":"项目 UUID","userId":"账号 UUID"}]}`。空安装的三份清单均为空数组。角色必须与复核结果一致（`owner` 或 `member`），不得沿用旧清单。已配置的本机所有者及每个保留账号的个人空间须复核。`pnpm admin resume <复核文件路径> --confirm` 会核销凭据并禁用未复核的访问。重启后重新登录；旧会话、未用邀请和原代次事件不再生效。

恢复点后若出现私有发布，不能通过移交绕过未决原单。已知结果仅补记，不自动标成交付。快照有原授权单时由仍有权的负责人在事项中核对；若快照早于授权，停服后用 `pnpm admin review-publications` 列出未决编号。核对只读旧库和外部回执后，按返回的 installationId、generation、approvalId、roundId 加上 outcome（success 或 failed）和 proof（核对依据），用受保护的 JSON 文件执行 `pnpm admin settle-publication <文件路径> --confirm`。无法确认时保持冻结，不另发一单。

恢复人工访问不等于恢复执行和付费。另保管数据根的 `journal/orders.jsonl`，不得从旧备份覆盖它。在停服状态运行 `pnpm admin review-charges`，比对报告、留存旧库和服务商原单。对每笔不确定订单，在独立 JSON 文件中填写 `installationId`、`generation`、`orderId`（报告中的 id）、原 `operationId`、`revision`、`resolution`（`settled` 或 `released`）、`actualMicros`（微美元；未收费为 0）和 `proof`，执行 `pnpm admin settle-order <文件路径> --confirm`。无可信流水时整条付费通道保持冻结，不按快照余额放行。

重新获取报告，核对所有未决动作和缺失的行动范围。确认无其他费用或副作用后，提交本次 `installationId`、`generation`、`sequence`、`checksum`、`checkedActions`（逐项核实的 `recovery.outcome.heldActions` 编号）和 `proof`，执行 `pnpm admin approve-charges <文件路径> --confirm`。仍有运行待核对时，在原事项单独确认停止状态。新节点须重新签发，预算也须重新明确，原队列不再派发。

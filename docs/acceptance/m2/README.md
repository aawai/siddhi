# M2 团队日常工作 · 联验记录

范围：[计划 §9.6](../../plans/SIDDHI_PROJECT_PLAN.md) 的 S03～S06、S13 定时备份与附件子集、S19 首采。基于 [M1-07](../m1/README.md) 与 [M2-00 / M2-04](https://github.com/aawai/siddhi/pull/7)。采样修订 [4ff5123](https://github.com/aawai/siddhi/commit/4ff5123d5a6802def2c2741a653cee6a73bf8222)；本批最终合入与主线状态以 PR 检查记录为准。本记录不代替 M3 的真实派发、运行和订单恢复或 M4 的全平台核销。

## 复现与退路

Linux x86_64，Node 26.11.1、pnpm 12.10.1、PostgreSQL 19.0、Playwright 1.66.1 / Chromium 1260。使用普通账号、[干净安装](../../../README.md)和独立临时根。准备依赖及浏览器之后，团队工作本身不需要模型、云存储或外部数据库。

```sh
pnpm install --frozen-lockfile
pnpm pg:install
pnpm exec playwright install chromium
pnpm check && pnpm build && pnpm test:unit && pnpm test:integration && pnpm test:pg && pnpm test:e2e
```

启动迁移按[锁文件](../../../reylo/reylo.lock)排序，先在隔离库校验迁移前备份；失败不开放写入。旧候选及签署不推断为新授权；升级的无序答复、同版本不明证据与原样重交按[升级反例](../../../tests/pg/evidence-upgrade.test.ts)核对。需退回时停机，用管理命令在独立目录核验同安装的原备份，复查成员和代次；已开放写入的实例只向前修复，不拿旧库覆盖后续工作。

## 业务核对

| 包 / 场景                   | 操作和可核对的结果                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M2-01 / S06                 | [表格、代码、受管图片、Markdown](../../../tests/e2e/m2-rich-editor.spec.ts)在可视编辑和重开后内容一致；[自动保存与历史](../../../tests/e2e/m2-drafts.spec.ts)验证首次显式共享、组合输入与源码期不提交、断网丢响应后只查原单、草稿换账号不可见、历史恢复遇到新写入不能覆盖。[离线导出](../../../tests/integration/exports.test.ts)重核清单和权限。 |
| M2-02 / S03                 | [方案与依赖](../../../tests/integration/graph.test.ts)覆盖必要子项、并行分支、循环拒绝和候选选区讨论；[跨身份会签](../../../tests/e2e/m2-cosign.spec.ts)验证交稿人不能自批，退回后沿用文稿不沿用验证或签署，全部签齐才完成。                                                                                                                      |
| M2-02 / S04                 | [条款变更](../../../tests/integration/clauses.test.ts)按文档、条件、决定人和前后版本确认影响；旧证据和越权代审拒绝，无实质变化须有理由，既有签署不重写。[队列](../../../tests/e2e/m2-reviews.spec.ts)另验失权清理、缩页连续处理和原编号重查。                                                                                                     |
| M2-03a～d / S05、S19        | [看板](../../../tests/e2e/m2-planning.spec.ts)验证键盘返回、批量归档找回、冲突重比、切账号停止；[交接](../../../tests/e2e/m2-handoffs.spec.ts)验证他人可按新版约定继续，不带出原草稿。[检索](../../../tests/integration/search.test.ts)先核权后排序，[收件箱](../../../tests/integration/inbox.test.ts)按快照水位重连，撤权不再暴露旧记录。       |
| M2-03e / S13 子集           | [上传](../../../tests/e2e/m2-shell.spec.ts)限额拒绝、断流续传、下载核对摘要；[真实 PG](../../../tests/pg/attachment-backup.test.ts)在分片并发期间做定时快照，隔离还原后再切换；空间不足保留上次有效副本，回收不破坏在用对象。                                                                                                                     |
| M2-04 / S07～S10 的技术前置 | [omp RPC](../../probes/M2-04-omp.md) 与 [Codex App Server](../../probes/M2-04-codex.md) 各自的批准、拒绝、中断、掉线和取回差异记录。探针使用隔离出口，不能当作真实模型修复。                                                                                                                                                                      |

### 同一批材料跨人接续

[浏览器旅程](../../../tests/e2e/m2-journey.spec.ts)把两份来源的三个条目同批提交，中间一条在批次前被另一人更正。响应按输入顺序为成功 v3、ITEM_STALE、成功 v3。切换 [标准](journey-standard-receipts.png) / [工作台](journey-clarify-receipts.png) 时，对照每条原始操作编号；冲突行未生成成功回执，保留待重比的说明。历史已落地标记不产生本系统的落地证据。

[数据库与 API 旅程](../../../tests/integration/team-journey.test.ts)用同两类夹具，先核对两份成功回执，再交接、撤权、重连和重新提交。失权身份读取批次、附件、旧导出、交接和导入来源均为 404。新执行者按更正后的材料核对第三份决定；离线解包逐行比对原始编号、决定、交接、附件内容与摘要。

## 两套来源与视觉复核

- **C11 / S06**：[Searcher 固定修订](https://github.com/aawai/searcher/tree/cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a)，项目所有者授权。[M1 的同题比对](../m1/README.md#复用与实屏对照)已有大纲、查找替换与撤销，保留同一编辑层，只加入表格、代码、受管图片、断线核对和历史恢复。个人导出包没有团队权限和历史签署，按 [ZIP 与文档快照](../../../tests/fixtures/imports/NOTICE) 的内容摘要适配，不导入个人存储、会话或数据库。[标准](journey-standard-searcher.png) / [工作台](journey-clarify-searcher.png) 读取同一个来源块及决定。
- **C12 / S04、S06**：[spec-clarify 0.9.3](https://github.com/aawai/spec-clarify/tree/6f157faf45236bd20b9073aba4c92927fab8a034)，[Apache-2.0](../../../tests/fixtures/imports/LICENSE.spec-clarify)。适配导出的编号、答复、被撤下条目和落地证据，不引入旧 CLI 或第二套决策状态。[标准](journey-standard-clarifications.png) / [工作台](journey-clarify-clarifications.png) 对照同一旧条目与新的决定；撤下仅留历史，已落地不算已验收。
- **C15 / S19**：[上游原版及复现](clarify-source/README.md)。取工作台的中性墨阶、短圆角、分区密度、当前行标识和琥珀原文提示，不导入全局 CSS 或另一套路由。悉地保留空间导航、权限范围、事项版本及逐项回执；区别于原版只有澄清结论的单据，明确区分答复、决定、落地和签署。窄屏按列表、原文和处理区切换，返回恢复焦点。浏览器用 N / P 切换、C 进入答复，另测 J、Enter、中文输入时切换主题及继续处理。

| 同视口对照                | 原版浅 / 深                                                                                | 悉地浅 / 深                                                                |
| ------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| 1280 × 800 · AC1 队列     | [浅](clarify-source/queue-light.png) / [深](clarify-source/queue-dark.png)                 | [浅](review-queue-light.png) / [深](review-queue-dark.png)                 |
| 1280 × 800 · AC3 输入焦点 | [浅](clarify-source/split-light.png) / [深](clarify-source/split-dark.png)                 | [浅](review-split-light.png) / [深](review-split-dark.png)                 |
| 390 × 844 · 列表          | [浅](clarify-source/narrow-queue-light.png) / [深](clarify-source/narrow-queue-dark.png)   | [浅](review-narrow-queue-light.png) / [深](review-narrow-queue-dark.png)   |
| 390 × 844 · 原文          | [浅](clarify-source/narrow-detail-light.png) / [深](clarify-source/narrow-detail-dark.png) | [浅](review-narrow-detail-light.png) / [深](review-narrow-detail-dark.png) |

窄窗冲突稿：[标准](journey-standard-narrow-conflict.png) / [工作台](journey-clarify-narrow-conflict.png)。[外观与编辑连续性](../../../tests/e2e/m2-shell.spec.ts)核对刷新记忆、断网、输入期间切换、选区、焦点和撤销；[看板](planning-board.png)至[返回原队列](planning-return.png)保留上下文。此轮不声明像素外观、全平台或正式 S19 已完成。

## S19 首次性能基线

[两轮原始记录](s19-initial.tar.gz)（SHA-256 `d5f10d306c8da52c72079d65fd89066b7a6c33e4d1870ccfac7770dccdc90a13`）。解包后 baseline1/ 为未通过的首轮，baseline2/ 为修复后从全新安装重跑的完整结果。environment.json 含源指纹、CPU、内核、PG 设置、生成种子、计时边界和超时；每项有冷请求、预热、逐轮原始样本及派生结果，完整轮的 summary.json 记录全选和判定。

```sh
out=$(mktemp -d)
S19_SERVER_CPUS=0-3 taskset -c 4-5 node --import ./scripts/offline.ts --import reylo/register scripts/scale/run.ts "$out"
```

本次为 Intel Core Ultra 5 125H，8 个可见逻辑 CPU、约 15.1 GiB 内存；服务与 PG 在 0～3，独立客户端进程在 4～5，同机 HTTP 回环。不同于 M4 要冻结的 4 vCPU / 8 GiB、独立局域网客户端与 SSD 参考环境。固定 50 名成员、10,000 事项、10 份文档；每项重启后先测首次请求，另预热 60 秒，10 会话每轮各 100 次；保存使用不同文档。每轮 P95 取 1,000 个时长升序第 950 位，不取三轮平均。通知从评论成功回执计时至在线收件人在 SSE 失效后取到对应提及。

| 项目                     | 候选上限 ms | 冷请求 ms | 第 1 轮 P95 ms | 第 2 轮 P95 ms | 第 3 轮 P95 ms |   失败 |
| ------------------------ | ----------: | --------: | -------------: | -------------: | -------------: | -----: |
| 事项列表 50 条           |         300 |      30.1 |           26.3 |           24.1 |           22.9 | 0/3000 |
| 普通事项详情             |         300 |      44.7 |           27.0 |           24.8 |           23.1 | 0/3000 |
| 单字「桥」               |         500 |      45.7 |           56.6 |           57.4 |           58.8 | 0/3000 |
| 双字「清单」             |         500 |      35.6 |           41.3 |           39.4 |           38.4 | 0/3000 |
| 混排「版本API」          |         500 |      28.8 |           33.6 |           32.0 |           31.7 | 0/3000 |
| 文档保存 102,400 字节    |         500 |      67.7 |          248.2 |          247.6 |          219.3 | 0/3000 |
| 提交回执至在线收件人可见 |        2000 |     404.1 |          448.7 |          466.0 |          498.8 | 0/3000 |

首轮在 18,000 次热态操作后，通知冷请求 3,035.6 ms，预热 40 次中 34 次超时或 HTTP 500，停止该轮，无完整 summary。定位到权限水位查询对可见事项反复顺序扫描：10,000 事项与 500 条文档事件的缩小样本，原计划扫描 350 次、执行 235.614 ms，物化可见集后一次、4.828 ms。此对照用于定位，不替代上表。保留权限过滤与可见水位，重跑七项；冷请求和预热零错误，热态 21,000 次零错误且逐轮通过，未调整阈值。

## 核验与回归记录

- **候选 [24f22f2](https://github.com/aawai/siddhi/commit/24f22f25a5694aa69864930fc14c9a04db893544) · 2027-01-01 UTC · Linux x86_64**。集成 Main。前置 [M2-00 / M2-04](https://github.com/aawai/siddhi/pull/7)，业务样例 d165917、实现 9b040a7、性能修正 4ff5123、联验修正 24f22f2。实现分工：M2-01 DraftRecovery / RichEditing / ScopeExport / LegacyBridge，M2-02 ClauseImpact / TeamGraph / AgreementTeam / ReviewDesk，M2-03 QueuePlanning / WorkspaceHandoff / SearchBlocks / InboxDelivery / Main，M2-05 JoinedReview / ScaleSampler / Main。
- **独立复核**：ReviewTeamEditor 复核编辑、草稿、图片及附件；ReviewTeamBasis 复核约定、依赖、会签和证据；ReviewTeamDesk 复核交接、检索与收件箱；ReviewTeamStorage 复核备份、迁移与导出。首轮发现的问题包括预览误触发刷新、验证与签署依赖快照缺口、旧版无附件表时的保留清单和 Markdown 转义。逐项修复后复审，原问题均通过。
- **第一次联验**：静态检查和生产构建通过，单元 14/14、集成 59/59、真库 42/42，浏览器 158/161。开发和生产两版在 [S02](../../../tests/e2e/entrypoints.spec.ts) 撤销回原文后仍出现相同草稿，禁用了选区提问；[S13](../../../tests/recovery/restart.spec.ts) 在登录标签页保持打开时，通知重连复用旧连接阻止停机。
- **修复与复测**：按标题、可见性、块编号、标记和属性比对完整编辑树；未决保存和有差异的分支仍需核对。进入停机期的后续响应不再维持连接。静态检查、构建、受影响的单元及集成 11/11 通过。修正窄屏断言的浏览器类型后，在相同限时下重跑完整浏览器矩阵，生产、开发及独立重启共 **161/161**，所有应用服务网络记录均为 0 次 TCP 外连。未放宽门槛；生产主包与编辑页有体积提示，保留为后续离线分发的容量核验项。
- **独立复审及再验证**：复审发现，在途提交后回到同稿会生成多余版本，输入法可能把中间字当作撤销，S13 旧标签页可能被重连抢先登出。[2ddb69c](https://github.com/aawai/siddhi/commit/2ddb69cc678496fe06d15c5edcd2cf0670422204) 修复后静态检查、构建、定向浏览器与重启 **49/49**。再审又发现首建密钥授权期间开启 Markdown 会丢失未应用源码，以及自动保存检查点返回时会用旧值覆盖组字前最后一次完整输入。[97ee150](https://github.com/aawai/siddhi/commit/97ee150c6a171aeef5535b87d9c4fc16b8d46a5f) 让源码代次变化触发重新核对，并将组字前完整输入与待提交快照分开保存。新增两条可控制延迟的用例，静态检查及构建通过，同一矩阵 **53/53**，独立复审通过。S13 仅在旧页核对前暂停收件箱请求，保留真实旧代次 401，并在重开后验证收件箱 200，恢复后未新增创建。

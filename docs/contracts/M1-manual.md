# M1-02b · 人工交付契约 v1.3

对应 [项目计划 9.5](../plans/SIDDHI_PROJECT_PLAN.md)。首版人工协作；前置 [工具链探针](../probes/M1-02-reylo.md)。依据 [schema.sql](../../reylo/schema.sql) 与 [迁移顺序](../../reylo/reylo.lock)，运行库与测试走同一迁移。安装元数据为 20261231123712，以下新增对象为 20261231124958。20261231131159、20261231131200 强制文档类型存在，并区分隔离冻结和实际切换时刻。20261231144407 增加 document_write_fences：与 receipts 相同的复合主键，外键指向空间成员；记录代次、目标、可选原请求摘要和重试许可，不回填已有回执，不保存正文。所有独立实体用 PG 的 uuidv7()；外部操作与编辑块采用客户端生成的随机 UUID，不按时间推断顺序。

## 持久化与事务所有者

| 组 / 读写模块         | 主外键、唯一性与事务范围                                                                                                                                                                                                                                                                                  | 反例与定位                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 身份 / identity       | accounts.handle 和 personal_owner 唯一；members 以空间和账号为键。projects、project_members、invitations 的复合外键限制同一空间。sessions、invitations 只存随机令牌摘要、期限和恢复代次。邀请兑换锁邀请并同事务建立身份、个人空间、团队及项目权限。                                                       | [空间外键](../../tests/integration/contract.test.ts)；M1-03 验重兑、CSRF、停用。                             |
| 文档 / documents      | documents 以延迟外键指向 document_revisions(document_id,revision)；document_blocks 以此加 block_id 为键，块序也唯一。权威内容为 body JSON，块纯文本为确定性索引。anchors 引用空间、修订、块、选区和上下文摘要。保存锁头，按预期版号与摘要更新，同事务追加修订和块。                                       | 同上：拒绝无修订的头；[重复块与选区](../../tests/unit/contract.test.ts)。                                    |
| 事项 / items          | items 用复合键约束空间、项目、成员和锚点；questions 归属事项，answers 只追加。decisions 以前驱与问题唯一（含空前驱），顺序判定不依赖时间。命令锁事项并检查 revision。                                                                                                                                     | 同上：跨空间项目、直接完成、已取消写入均拒绝。                                                               |
| 交付 / delivery       | agreements 每事项版本唯一，同一事项只有一份当前约定和一份提案。conditions 保存条款 ID、修订与序号。candidates 与父稿属于同事项。evidence 绑定约定、候选、条件及修订；review_rounds 固定候选，round_evidence 只接纳同候选和条件的证据。signatures 以轮次和签署人唯一。指针独立记录当前、认可、交付与发布。 | [错误条件修订与并发双签](../../tests/integration/contract.test.ts)；业务层须在同一把事项行锁内重读整组依据。 |
| 公共写入 / write      | receipts 以空间、身份、命令、操作 ID 唯一。事务级 advisory lock 串行相同键；先复核权限再比较规范摘要。业务、回执、audit 和唯一 audit_id 的 outbox 一起提交；外部操作不在事务内。                                                                                                                          | [提交前异常、响应丢失、同键异内容](../../tests/integration/contract.test.ts)。                               |
| 实例和恢复 / database | installation 单行，磁盘安装 ID 和 PG system identifier 双核对。backups 保存摘要与结果；recoveries 保存唯一递增代次、恢复点、切换时间、一次性凭据摘要和复核账号。恢复期间不得调度或使用旧会话。                                                                                                            | [异库、版本、重启](../../tests/pg/instance.test.ts)；恢复切换由 M1-02a 验证。                                |

## HTTP /api/v1

JSON 格式。修订号为正的 32 位有符号整数，越界返回 400 INVALID_INPUT。操作者由服务端会话确定，客户端不能覆盖身份、任意设置状态或传入签署人。契约：[身份](../../shared/identity.ts)、[文档](../../shared/documents.ts)、[事项和验收](../../shared/items.ts)。GET /session 返回会话及可见空间；POST /setup、/login、/logout、/redeem、/teams 处理账号与空间；POST /workspaces/:id/projects、/workspaces/:id/invitations、/projects/:id/access、/workspaces/:id/disable 管理协作范围。GET /projects/:id 仅返回获准访问的项目。会话顶层的 localOwner 仅表示当前登录人是否为本机所有者；跨空间停用只能由同时拥有团队的本机所有者执行。设置、登录、兑换、退出、成员授权和停用成功返回 `{ "ok": true }`，团队和项目创建返回 `{ "id": "UUID" }`。邀请响应仅一次携带 token、expiresAt；用链接片段传递邀请码，兑换时由新成员设置自己的口令。GET /workspaces/:id/items 和 /workspaces/:id/documents 只列当前可见记录。POST /documents、/documents/:id、/items 和 /items/:id/commands 分别创建、保存文档、创建事项和追加事项命令；GET /documents/:id 和 /items/:id 读取详情。文档详情接受 `?revision=正整数` 查阅指定版本，仍按当前范围授权。列表按最近更新返回可见的摘要数组。事项详情 source 固定原文，locatedSource 仅在能可靠定位到当前修订时返回，不覆盖原位置；源文不可见时两者均为空。GET /workspaces/:id/receipts/:command/:operationId 重查原操作，权限与读原资源相同。命令名为 `document.create`、`document.save`、`item.create` 或 `item.` 加命令 type；无回执返回相同的 404。

创建事项请求、回执：

```json
{
    "workspaceId": "01988888-0000-7000-8000-000000000001",
    "projectId": null,
    "operationId": "01988888-0000-7000-8000-000000000002",
    "title": "修正错字"
}
```

```json
{
    "id": "01988888-0000-7000-8000-000000000003",
    "revision": 1,
    "operationId": "01988888-0000-7000-8000-000000000002"
}
```

签署必须提交完整基准。示例仅表示请求形状，服务器逐个比对 ID 及修订：

```json
{
    "type": "accept",
    "revision": 3,
    "operationId": "01988888-0000-7000-8000-000000000004",
    "baseline": {
        "roundId": "01988888-0000-7000-8000-000000000005",
        "agreementId": "01988888-0000-7000-8000-000000000006",
        "candidateId": "01988888-0000-7000-8000-000000000007",
        "evidence": [
            {
                "id": "01988888-0000-7000-8000-000000000008",
                "conditionId": "01988888-0000-7000-8000-000000000009",
                "conditionRevision": 1
            }
        ]
    }
}
```

不可见和不存在均为 404 NOT_FOUND。冲突返回 409；IDEMPOTENCY_CONFLICT 不回显旧请求，DOCUMENT_STALE 带 revision 与 digest，DECISION_STALE 带 predecessorId，SIGNATURE_STALE 和 ITEM_STALE 带 revision，客户端重取有权详情并比较，不覆盖草稿。例：

```json
{
    "error": {
        "code": "SIGNATURE_STALE",
        "message": "验收依据已变化，请重新核对",
        "details": { "revision": 8 },
        "requestId": "01988888-0000-7000-8000-000000000010"
    }
}
```

## 稳定块与选区

以 Milkdown/ProseMirror doc 的顶层节点为块，attrs.blockId 不进入 Markdown。首次创建、粘贴副本与新增块获得新 ID；插入前文不移动旧 ID。拆段保留首段，后段新建；合并取首段，删除的 ID 不复用。原文位置用块正文的 UTF-16 半开区间，保留空白，硬换行记一个换行符，块内嵌套块的相邻正文以换行分隔；上下文指纹用选区及左右文。优先按原 ID 匹配；原块失踪、匹配不唯一或上下文冲突不得自动绑定同文副本。显示原修订与当前差异，由人重选。版本比较以规范文本为准，L0 不猜测语义。

## 原子转换

每行均写 audit 和 outbox（事件名为命令），同操作 ID 同内容在复核权限后返回原回执，异内容 409；不同 ID 重新执行全部基准和状态检查。未列转换、条件不足为 422，职责不符为 403，版本冲突如上。状态入口见 [transitions.ts](../../shared/transitions.ts)。

| 对象 / 原状态                 | 命令与角色、基准                                                | 同事务变更与后继；拒绝路径                                                                                   |
| ----------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| 事项 / 无、待处理             | create、expand、assign、start；提出者或负责人，当前 revision    | 建立待处理，展开保留 ID；仅指派不启动；开始进入进行中。无结果不能签。                                        |
| 事项 / 未完成、已取消、已完成 | cancel、restore、reopen；负责人，当前 revision                  | 取消冻结，恢复或纠错回进行中，旧签署不移到新轮次。不可从已完成取消。                                         |
| 问题 / 未决、已答、已有决定   | ask、answer、decide；参与者、指定答复人、负责人，决定需匹配前驱 | 只追加；答复不解除必须正式决定的阻塞。依据变化使旧轮失效，保留历史。                                         |
| 约定 / 无或生效、草拟、待确认 | propose、requestConfirmation、activate；负责人，预期提案 ID     | 固定目标、范围、分工、来源与条件；草拟→待确认→生效。批准时旧版才取代，旧候选不能继承。存在争议停止相关送验。 |
| 候选 / 无、提交、退回或送验中 | submit、abandon；执行人，当前约定与事项修订                     | 追加父子版本；弃稿与替换使旧轮失效。只在快速事项中同时产生单条件隐式约定、说明证据与待签轮。                 |
| 验证 / 待验、已通过或失败     | verify；执行者或验收人，候选、条件及修订                        | 追加 pass / fail，旧记录不覆盖。错误候选或修订拒绝。                                                         |
| 验收 / 进行中                 | requestReview；负责人或执行人，当前候选和完整证据               | 固定本轮证据，进入待验收；缺必需通过、阻塞和依据失效均拒绝。                                                 |
| 验收 / 待验收                 | return、accept；指定验收人，完整 baseline                       | 退回附理由并回进行中；通过则签署当前轮，认可并交付指定候选，不发布。换版、重复签署、错签拒绝。               |

### 双人交付（M1-06）

20261231151807～09 迁移依次增加字段、并发创建索引并校验约束。item_source_history 按事项和变更前修订唯一，原锚点、decisions.anchor_id 均有同空间外键；仅在负责人复核同一文档的更新修订后替换当前引用。candidates.implementations 为不可变 JSON 数组，既有快速候选为空数组，写入时由 [交稿处理](../../src/delivery/manual.ts) 按生效快照逐项校验。item_evidence 支持按事项和证据顺序读取。生产者 [命令入口](../../src/items/commands.ts) 以及 [汇总查询](../../src/items/story.sql) 和消费者 [事项页](../../web/src/items/page.tsx) 同批切换；旧的快速提交无需传新增参数。反例见 [双人交付](../../tests/integration/delivery.test.ts)、[版本基准](../../tests/integration/basis.test.ts) 及 [浏览器脚本](../../tests/e2e/delivery.spec.ts)。

- 标准事项沿用 POST /items/:id/commands 的 revision 和 operationId。负责人确认 decide 必须提交 questionId、predecessorId、sourceRevision（无来源为 null）、body。指定人逐次答复，不代签、不覆盖决定。决定要求已有答复。前驱冲突 409 DECISION_STALE；来源变化停止签署，负责人用 reselect 提交同文档最新修订的完整 source，旧选区按事项修订保留在 sourceHistory。原文重选不沿用旧决定，沿用结论仍须重新确认。
- 负责人 propose 指明 assigneeId、acceptorId、sourceRevision、scope、preserve、exclusions 和至少一条必需的 conditions（body 写明检查方法和所需证据）。复用当前条款 ID 才能演化其修订；新条件省略 ID。requestConfirmation 和 activate 均携 agreementId，提案不可原地修改，重拟产生下一版。确认前不得按新草案交稿，激活后由负责人 assign 约定中的执行人。已有同人指派可以保留。
- 标准 submit 附 agreementId、body 和 implementations，每项为 {decisionId, change, evidence}，与当前约定内正式决定一一对应；仅快速事项用单独的 body。回执是该候选不可变的一部分，不是逐条件通过证据，也不是签署。退回的稿件不可原样再次送验。verify 绑定 candidateId、conditionId、conditionRevision、verdict 与 body；requestReview 绑定 candidateId。验收或退回必须带本轮完整 baseline，前驱候选的任何依据均不可用于新版。
- 决定、约定、交稿和签署均在事项行锁内核对当前依据，来源头使用共享锁。更正决定、重选原文、阻塞性追问、提出新约定或替换候选时终止待签轮次，不动既有退回、认可、交付和发布事实。换版后验收方须重新逐项检查。M1 只对整份约定保守复核，不提前启用 M2 条款级复用。

### 复核顺序与恢复（M1-06 修订）

- 20261231154657～20261231154700 迁移加入问题及答复的同空间锚点、问题、答复、证据和轮次的事项修订，并在线更换证据索引。历史无可证实定位时返回 null，不猜测旧选区；修订 0 表示本字段引入前的记录，不改已冻结的轮次。新写入在事项行锁内取生效修订。证据的 itemRevision 在升级前为 null；同条件仅有一条旧证据时可核对，多条旧记录无法判定先后时须新增核对，不能以 ID 顺序代替通过结论（[升级反例](../../tests/pg/evidence-upgrade.test.ts)）。新证据按事项修订排序，同条件最后一次核对为准；正式决定沿前驱链排列，不依赖数据库时钟或 UUID 的先后。问题与答复各自的 sourceRevision 对应当前或历史选区，不随重选漂移。升级前的答复 itemRevision 也为 null；有多条且没有新答复时并列展示，不指定最新答复。
- 取消后恢复、签署后重开均复核已有约定的来源、决定和人员权限。失效提案不能自动退回旧授权；失效约定结束，未验稿弃用，须重新确认分工，原签署、退回和交付不变。快速事项和标准事项在同约定下原样重交退回稿（含仅调整落地回执次序）返回 422，不生成新稿。升级前已提交的同稿也不能送验或认可。退回仍要求当前的人员、约定、轮次、候选与完整冻结证据一致，但不要求历史证据重新证明通过，因而也能附理由退回无法判定顺序的待验稿；已经签署的历史不变。版本比较按决定 ID 对齐改动位置及落地证据，不能只比正文。

## Searcher 文档会话的移植边界

依据 [Searcher 固定修订的编辑会话](https://github.com/aawai/searcher/blob/cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a/web/src/features/documents/document-session.ts) 和 [丢响应反例](https://github.com/aawai/searcher/blob/cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a/web/src/features/documents/document-session.test.ts#L2237-L2299)，按作者授权移植。编辑器沿用 Milkdown 命令、选区工具、大纲和文内查找；序列化与保存改接带稳定块 ID 的文档树。M1 始终显式保存，首次保存前显示目标和可见范围。输入法组字、只读历史和冲突待处理时不写入。跨重开草稿、编辑后防抖自动保存、附件与旧系统导入按 M2-01 验收。

同一编辑器内剪切、复制保留富文本，不从系统剪贴板解析外来 HTML。Markdown 无身份元数据，重复段落按已认出的前文分组匹配，无法排除歧义时不沿用旧 ID。标题内及段尾的硬换行用 `&#10;` 表示；普通段落中的自然折行仍是软换行。

### 查单与防串号

- 写入和查单在同一会话上共享锁，退出与撤销仍排他。JSON 请求上限 1 MiB（UTF-8）；客户端发送前检查，超限直接保留编辑并提示缩减，不进入未知状态；服务端独立拒绝超限请求。保存结果抵达时若正在编辑 Markdown 源码，先等待应用或取消，再重读最新有权正文，判断是否还有新编辑。

- GET /session 登录后返回 epoch（安装 ID 与恢复代次），未登录时为 null。已登录页面固定携带 `X-Expected-User-Id`、`X-Expected-Epoch`；服务端先按当前 Cookie 认证，再比对两个条件。不符返回 401 ACCOUNT_CHANGED / EPOCH_CHANGED，丢弃页面中的旧数据。旧客户端其他接口未带条件时仍只按当前会话授权，不能据此发起新查单。M1 只在 sessionStorage 按 epoch、用户、空间和项目（或直属空间）保存创建操作 ID；请求、基准、后续编辑和重试许可只在内存，恢复后不扫描别的命名空间。
- 旧 GET 回执接口只证明成功；404 不证明未提交。新接口 `POST /workspaces/:id/receipts/:command/:operationId/check?target=…` 必须带两个预期条件。创建时 target 为项目 UUID 或 workspace，保存时为文档 UUID。请求体为原始冻结的 JSON 请求（用于服务器计算规范摘要，非保存命令），刷新丢失快照后传 JSON null。冻结负载查单返回 400 INVALID_INPUT 时，仍用同一编号、目标和 JSON null 核对；若未提交则隔离该编号，修正内容只可手动另存为新操作。服务端重验当前范围、目标和回执资源。拒绝不一致的范围、命令、操作编号；查单不写文档、版本、业务审计和待投递事件。
- [响应](../../shared/reconciliation.ts)：取得同键事务锁后已提交则返回 `{"state":"committed","receipt":…}`，当前权限下另取最新修订；无后续编辑读取新版，有后续编辑则保留，远端又改变时并列比较。拿不到锁返回 `{"state":"processing"}`；不同恢复代次的旧隔离记录返回 `{"state":"unknown"}`。在途只可继续核对，等待超时、网络失败或 404 不能重发、不能自动新建，撤权后隐藏正文。
- **确认未提交**必须在同键事务锁内重查回执并原子设置隔离记录。先查单则迟到的原写入不能提交；先写入则查单只能看到在途或提交结果。返回 `{"state":"absent","retryToken":"UUID"}` 后才允许手动携带 `X-Document-Retry` 重试同一编号、同一目标、同一冻结负载。再次核对未提交会换发许可并使旧许可失效；同键异内容 409 IDEMPOTENCY_CONFLICT，旧许可或迟到的未授权写入 409 WRITE_FENCED。原快照丢失时 retryToken 为 null，永久结束旧操作，明确提醒后只能重新编辑并显式保存为新操作。成功仍由 receipts 去重，旧提交正常可查。反例见 [文档测试](../../tests/integration/documents.test.ts)。

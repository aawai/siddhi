# M4-01 · 委托、验证与发布契约（v1）

衔接 [M1 人工签署](M1-manual.md)、[M2 团队](M2-team.md) 和 [M3 执行](M3-execution.md)。[模式](../../shared/delegation.ts)、[托管](../../shared/hosted.ts)、[事项](../../shared/items.ts) 是严格输入契约。下文路径均相对 `/api/v1`。迁移按 [锁文件](../../reylo/reylo.lock) 中 20270101073238～20270101081827 的顺序应用；结构见 [schema.sql](../../reylo/schema.sql)。

## 从辅助到交稿

- GET /{workspaces|projects|items}/:id/delegation 返回各级上限、项目默认、实际模式上限、配置指纹 token 与 editable。POST 同路径携带 operationId、token、ceiling；项目必传 defaultMode，事项可用 null 继承。空间所有者、项目负责人、事项负责人仅改对应层。过期指纹拒绝。delegation_policies 用三个范围键（NULL 也比较相等）唯一定位，一次写入递增一次 revision，恢复继承也保留修订号。撤权与关停共用模型门闩，事务内收回超限行动；提高后不重放。
- L0 手动。POST /items/:id/execution/hosted 复用 M3 指定执行方、材料、预算、停止条件和单次授权；L1 给建议，L2 有明确同意才与人工稿对照，皆不写正式候选。L3 仅按已固定的文件规则执行，L4 先交逐文件工作清单。边界变化、需新判断、预算或修正次数耗尽均停下。受托检查记录 evidence.delegated_run_id，不冒充人的核验。单主执行方不得代替独立验证人、风险承担人或会签人。反例：[委托](../../tests/integration/delegation.test.ts)、[边界](../../tests/integration/delegated-boundaries.test.ts)。

## 从候选到交付

复用事项写入口、登录身份和预期修订。锁定事项与当前依据后，命令、审计、回执与待投递事件同事务成功或回滚。operationId 同键同输入复核访问后返回原结果，异输入拒绝。权限不足不写；旧轮次或证据冲突返回 409 SIGNATURE_STALE，非法转换返回 422 INVALID_TRANSITION。非明确允许的跨版本写入均拒绝。

| 原状态、操作者与命令                                                                      | 绑定与唯一性                                                                                                                                      | 成功与拒绝                                                                                                                                                                                      |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 在办，执行人 submit；退回或重开后的局部改稿                                               | revision_scopes 以事项及修订唯一，绑定同一约定的来源候选、授权人、行号与原因；candidates.revision_scope_id 记录所用授权                           | 仅改授权区间，保留区间外文字和材料；expandRevision 需另作有权决定且严格扩大原范围。禁止借新稿、补丁或恢复绕过。                                                                                 |
| 在办，执行人 restoreCandidate                                                             | 同一约定下已放弃或认可的候选；restored_from 指向恢复来源，parent_id 指向时间上版                                                                  | 重验来源、附件、Git 和摘要，生成新候选。原签署、例外和发布不继承。                                                                                                                              |
| 验证失败，风险承担人 approveException                                                     | conditions.policy 冻结类别与风险人；quality_exceptions 唯一绑定当前失败证据、候选、条件修订、原因、期限及后续处理                                 | 仅允许显式可豁免的质量项。过期、换证据、代次变化须重新验证，不能续用旧例外。                                                                                                                    |
| 送验、会签、退回                                                                          | review_rounds 绑定约定和候选，round_evidence 冻结证据与例外。撤权写入 delivery_revocations，以约定为主键                                          | 逐人签署，末签再核验。退回留理由，失效例外不能签成。发布型约定签齐仅更新 accepted_id，保持在办；普通候选按原约定交付。                                                                          |
| 项目负责人或直属空间所有者 approvePublish；原授权人记录结果，有权者核对原单 recordPublish | publication_approvals 绑定轮次、候选、摘要、目标、代次和期限；每事项最多一笔 pending/unknown；publication_receipts 每单最多一次未知、一次最终结果 | 只登记人工发布，不代调用外部服务。未知先按原标识核对；撤权、超期后只记历史。仅当前有效成功结果更新 delivered_id、published_id 并完成。失败或新稿不动原交付指针；handoffs 冻结交接当时四个版本。 |

[服务端验收与撤权反例](../../tests/integration/formal-delivery.test.ts) · [限定修改](../../tests/integration/revision-scope.test.ts) · [多身份浏览器](../../tests/e2e/m4-acceptance.spec.ts) · [历史数据升级](../../tests/pg/evidence-upgrade.test.ts)

## 恢复旧备份

授权扣减、撤权后重新加入与恢复管理员手工移除都要留下撤权边界。尚无对应约定的撤权编号随最近一次 execution_recovery.outcome.missingAgreements 保留。recovered_publications 按原授权 ID 去重，保留轮次、回执 ID、时间和结果；原单、原作者可能晚于恢复点，故不建指向早期业务行的外键，不复制私有备注。已知结果只关闭旧单，不推进交付。已出现成功或未决发布却没有原单的签署轮次不得重新授权。缺少原授权记录且外部结果仍未知时，publication_holds 按原单 ID 唯一冻结事项和私有项目移交，宿主只能凭代次、轮次、原单与证据逐项核对，不能恢复发布授权。冲突的轮次或终局结果中止切换。[跨空快照、项目移交与提前回退](../../tests/pg/delivery-recovery.test.ts)。

# M3 · 受控执行验收

## 人工 Git、运行与资金边界（M3-00～03d）

下列记录来自 Linux x86_64 非特权进程、Node 26、原生 PG 19、Chromium、隔离裸仓库与本机回环样本。账号、材料、订单和金额均为测试样本，未向真实模型发出请求。这组检查不代替 M3-03e 网关、M3-04 双执行器或 M3-05 公网 HTTP 与外部节点联验。

| 路径              | 核对结果                                                                                                                                                         | 证据                                                                                                                                                                                |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S07 人工 Git      | 从固定引用检出，基线和候选按 SHA 区分。换候选后原 CI 不转移；修改禁写文件、任一重命名越界均整批拒绝。                                                            | [差异](git-review.png) · [窄窗历史](git-history-narrow.png) · [路径反例](../../../tests/integration/git-scope.test.ts)                                                              |
| S08、S09 运行身份 | 双领取仅当前代次生效。失联、材料改版或撤权后不能靠重放续租，迟到结果不能覆盖人工版本。这里只核验服务层和浏览器管理。                                             | [范围](execution-scope.png) · [接回](execution-stopped-narrow.png) · [事件与重放](../../../tests/integration/execution.test.ts)                                                     |
| S08、S10 沙箱     | 仅导出材料及只读依赖可见。宿主连接、宿主凭据与数据库隔离；允许的出口为回环桥接到固定 Unix Socket。预检失败不启动执行器。                                         | [隔离与中断实测](../../../tests/integration/sandbox.test.ts)                                                                                                                        |
| S08 动作审批      | 改目标、参数、费用、代次、过期、接回均拒绝；推送与建 PR 不能共用审批。真实浏览器一项已准、一项待审，先填拒绝意见再答复同一运行：草稿保留；接回后两项均显示失效。 | [待审批](pending-approval.png) · [接回后](takeback-approval.png) · [审批竞争](../../../tests/integration/approvals.test.ts)                                                         |
| S10 额度与回执    | 空间、项目、行动取最严限制。两单各预占最后 10 微美元，只有一单成功；重复者取消不得释放原单。预占 8、核对实付 7、剩余 3。                                         | [预算范围](budget-scope-narrow.png) · [额度竞争](../../../tests/integration/metering.test.ts) · [传输故障](../../../tests/integration/paid-result.test.ts)                          |
| S13 旧备份        | 旧库排空后只读比对独立流水；核对恢复点后才出现的订单。原节点和预算不复活，旧队列不补发。无可信流水整条付费通道冻结。                                             | [流水故障](../../../tests/integration/order-journal.test.ts) · [跨恢复点核对](../../../tests/pg/order-recovery.test.ts) · [签署与旧标签页](../../../tests/recovery/restart.spec.ts) |

### S10 传输记录

本机订单服务接到提交后直接断开响应，按同一操作编号查询，随后模拟首次文件传输失败。按接收端实际方法和路径断言如下，编号以 `{id}` 脱敏：

1. `POST /orders/{id}`，已受理后断连，冻结 8。
2. `GET /orders/{id}`，核对回执后结算 7。
3. `GET /files/{id}`，返回 503，账目不变。
4. `GET /files/{id}`，仅取回原文件，订单总数仍为一。

### 复核入口

按[开发说明](../../../README.md)安装依赖并构建。沙箱样本要求可用的 bubblewrap、用户命名空间与 seccomp；不满足时测试失败，不跳过。下面两组分别核验 API/存储边界与生产构建/重启路径。

```sh
node --import ./scripts/offline.ts --import reylo/register --test --test-concurrency=3 tests/integration/{git,git-adoption,git-scope,execution,sandbox,approvals,metering,order-journal,paid-result}.test.ts tests/pg/order-recovery.test.ts
pnpm test:e2e tests/e2e/m3- tests/recovery/restart.spec.ts --project=production --project=restart
```

## 模型与网关（M3-03e）

**样本边界**：本地回环实测与 CI 的隔离网络实验均不接触外部模型或真实凭据。CI 的公网地址只分配给新网络命名空间内的回环设备；脚本拒绝默认路由、其他链路和特权测试进程。不能用这组证据核销 M3-05 公网 HTTP 生成。

| 检查               | 实测口径和判据                                                                                                                                                                             | 入口                                                                                                                                                                               |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 服务商、模型与权限 | 切换来源或端口后不沿用凭据与放行。手填 ID、排序、能力未知、停用、拒绝刷新；保存或授权已提交但响应丢失时回读，重试使用原操作编号。                                                          | [用途分别授权](model-grants-desktop.png) · [窄窗风险提示](model-target-narrow.png) · [深色清单](model-list-dark-narrow.png) · [生产浏览器](../../../tests/e2e/m3-models.spec.ts)   |
| 四类目标           | 校验证书与错误 SAN，对公网 HTTPS、公网 HTTP、私网和本机分别核对默认值、用途、网络类别、同源授权、换端口、撤销、重定向 与实际连接数。                                                       | [命名空间入口](../../../scripts/model-lab.sh) · [收发计数](../../../tests/lab/model-origins.ts) · [传输反例](../../../tests/unit/models.test.ts)                                   |
| 单次用量           | 回环样本输入 11、输出 2，单价均为每百万词元 1,000,000 微美元。预算 8,300，结算 13，余额 8,287；重放无第二次出站。写终帧失败不重复扣费，缺少用量或终态不报结清。                            | [逐请求](../../../tests/integration/model-gateway.test.ts) · [三类响应协议](../../../tests/unit/model-protocol.test.ts)                                                            |
| 关闭与恢复         | 排队、预占未发、流中分别关闭并重启。发送意图、交给传输层、明确未发与拒绝重放分记；缺回执的意图待核对。接回、失联、转入待核对、停用能力和撤销来源会截断在途流。旧快照不恢复可用密钥或放行。 | [在途撤销](../../../tests/integration/model-revoke.test.ts) · [清单与换源](../../../tests/integration/ai-catalog.test.ts) · [冷启与试恢复](../../../tests/recovery/models.spec.ts) |

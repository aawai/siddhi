# M4 · 委托、终验和运维

## M4-01 · S11、S12

候选 [545b91d8cd](https://github.com/aawai/siddhi/commit/545b91d8cdbf4241f3a0f2fdfd869309fe77f084)。证据来自隔离测试身份、真实浏览器、原生 omp 与本机 Qwen3.5-4B，使用专用样本，不是生产账号或真人评价。按 §9.8，公网 HTTP 鉴权仍单列，未用本地结果代验。

- [同一项目的运行、动作、逐笔金额及验收指针](delegation.json) · [演练步骤](../../../tests/lab/delegation.ts)。L0 手工对照；L1 建议与 L2 [影子](shadow.png)各经一次答复，不产生正式候选。L3 直达、受限修正、越界和新增业务判断各一件；首次自检失败后在原计划内再试一次并通过。越界与业务提问两次均先停问再终止，不因答复扩大授权。L4 [目标委托](goal.png)产生候选和验证依据，留在待验收。7 组委托共 8 次运行，16 笔订单均结清为零，没有自动认可或交付。
- [退回、条款差异与独立验证](s12-evidence.png) · [交付指针](s12-versions.png) · [窄窗深色](s12-versions-mobile.png)。V4 待验收、V3 最近认可、V1 实际交付且已发布。V3 发布失败不改原交付。独立核验同事仍可在验证后退回；局部重做限制到原授权行，放弃和恢复不抹掉来源。见[浏览器](../../../tests/e2e/delivery.spec.ts)、[服务端边界](../../../tests/integration/formal-delivery.test.ts)和[多恢复点验收](../../../tests/pg/delivery-recovery.test.ts)。
- 复核后重测：收回授权后不能借旧批准恢复权限；例外须检查期限与代次。回退至发布前乃至事项创建之前，仍保留待核对的发布，不重发。保存恢复用例在查单边界同步跨标签页修改，不强迫写请求超过产品超时。首轮完整 CI 还发现局部修订与依赖图用例在共享安装上重复注册同一账号；现按场景使用独立身份，成组回归。

## M4-02 · S17

[平台原始记录、时间和压缩包 SHA-256](platforms.json) · [四平台任务](https://github.com/aawai/siddhi/actions/runs/53112508216) · [工作流](../../../.github/workflows/distribution.yml)。原生包均固定 Node 26.11.1、theseus-rs PostgreSQL 19.0.0，服务端未发现原生 npm addon；Linux 发布下限为 glibc 2.36，不把托管机环境等同于所有发行版。三个原生隔离环境均无法访问外网，看不到 Docker、系统 PostgreSQL 或其命令。校验能拒绝变更过的包；首次建事后关闭浏览器，服务仍就绪。停服再启动保留原实例与事项，另一 PostgreSQL 进程未改变。重复安装服务与别名路径均被拒绝，移除服务不删数据。

| 目标         | 运行方式                                                                                                                              | 重启实屏                 |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| Linux x86_64 | 原生，systemd 用户服务                                                                                                                | [查看](linux-x64.png)    |
| Linux arm64  | 原生，systemd 用户服务                                                                                                                | [查看](linux-arm64.png)  |
| macOS arm64  | 原生，launchd                                                                                                                         | [查看](darwin-arm64.png) |
| Windows x64  | Windows 浏览器访问 WSL2 + Compose，复用经校验的 Linux x64 包。重复启动与卷锁检查通过，容器下线再启动保留原事项。不是 Windows 原生安装 | [查看](windows.png)      |

这是分项验收，不等同于 M4 整批或 V1.0 放行。

## M4-03 · S13、S18

**Partial · 三个原生目标首轮。** [候选 dcedc4dd05](https://github.com/aawai/siddhi/commit/dcedc4dd059b18597639c11c9b6c9d5be42d3b87)，前置 [M4-02](https://github.com/aawai/siddhi/commit/513cdece7030d26317cbe97ba266a86a9071c138)。[构建、时间与归档 SHA-256](continuity.json)区分安装包、包内清单和 GitHub artifact；[原始记录](continuity.tar.gz)含每平台 7 份脱敏 JSON。[四平台任务](https://github.com/aawai/siddhi/actions/runs/53120869305)与[回归](https://github.com/aawai/siddhi/actions/runs/53120869286)通过。Windows 仅复跑 Compose，不列作原生升级。安装和演练命令以[工作流](../../../.github/workflows/distribution.yml)为准，以下实屏取自 Linux x86_64。

| 目标         | 备份取回                    | 隔离恢复                       | 更新与故障           |
| ------------ | --------------------------- | ------------------------------ | -------------------- |
| Linux x86_64 | 本机、挂载、S3 各手动及定时 | 有流水、缺流水、缺密钥分别通过 | PG 19→19、18→19 通过 |
| Linux arm64  | 本机、挂载、S3 各手动及定时 | 有流水、缺流水、缺密钥分别通过 | PG 19→19、18→19 通过 |
| macOS arm64  | 本机、挂载、S3 各手动及定时 | 有流水、缺流水、缺密钥分别通过 | PG 19→19、18→19 通过 |

- **03a** [目标演练](../../../tests/lab/backup-targets.sh)使用 16,777,253 字节附件。[仅本机](backup-local.png)提示整盘风险；[挂载不可用](backup-mount.png)、[S3 上传中断](backup-s3.png)均显示失败且未替换最近成功副本。S3 兼容端为隔离 SeaweedFS，按分片上传，不代表已在云账户投产。
- **03b** [恢复演练](../../../tests/lab/continuity.test.ts)通过安装包启动和管理入口运行。T0 留有登录、邀请、租约与待派发意图；T1 停用成员、撤销节点、完成原单并新增一单。T2 旧会话、邀请及租约均不可用，先恢复人工读写，再分别核对账本、凭据与新运行授权。重登后[旧创建请求](no-key-t2-writer.png)被拒，不重播旧草稿；[正文](no-journal-t2-document.png)、[退回与认可](verified-t2-history.png)、附件摘要及限时诊断脱敏均核对。额外冷副本经包内校验后，在目录切换时强杀并用原包重启；网络计数只针对受观测的这一段，不外推全程。
- 每分支原环境两次 POST、随后两次按操作号 GET，无重发。模拟订单分别 3、5 微单位，不发生供应商费用。有独立流水时补一笔、修一笔；缺主密钥必须重新授权。缺流水两笔均待核对、冻结 10 微单位，费用通道继续关闭，并非清零解冻。
- **03c、03d** [更新演练](../../../tests/lab/upgrade.test.ts)：同主版由上一版真实发行包写入；PG 18.7 采用独立可读写样本服务，不冒充历史版本。两路先拒绝不可写备份目录；跨版另在导入事务中、导入完成而核验回执未落盘时中断。每次均重新启动原服务并写入；切换后分别保留旧服务 2、4 条写入。重试返回同一备份回执；新服务写入后强杀再启动，不回退。正常启动与更新走包入口，定点中断才用经校验的包内 Node 预加载观测器。
- 集成与独立复核身份分离。复审发现原先部分演练绕过安装包、自动更新后显式更新可能再次切库，改用真实包并复用已核验回执。观测器首次也加载到 SQL 工作线程而超时，限主线程后重验。恢复回放与升级中断分别由独立审查身份复核；上述为首轮记录。

[执行与独立核验记录](https://github.com/aawai/siddhi/pull/14#issuecomment-8280289831)：Siddhi-Lead 集成，TemporalFixture43、ActualRestore43、ActualUpgrade43-2 分别实现时序、恢复与更新；VerifyInterrupted43、VerifyReplay43 分别复核恢复和升级。ReleaseEvidence43 复审发现两项证据不足：强杀不能证明真实核验失败时的退路，正文需在恢复人工读写前按修订核验。因此保留上述原始结果，补验另记；各身份均为隔离自动化角色，不是用户访谈。

## M4-03 复查补验 · Done

[补验修订 91c9858ff7ed](https://github.com/aawai/siddhi/commit/91c9858ff7edcc79d2c5adfc4d95cc9107fe8e12) · [三种原生包与 Windows Compose](https://github.com/aawai/siddhi/actions/runs/53134465273) · [原始记录索引](../m4-trial/README.md)。Siddhi-Lead 实施，ReleaseEvidence43 逐平台复算后撤销三项阻断。之前的 Partial 仅说明首轮证据，不据此倒填通过。

- 三种原生平台各在第二次 PG 19 导入已成功的隔离副本改动一处签署。更新程序均自行拒绝切换，退出 1，无强杀信号；回执为 `MIGRATION_FAILED / UPDATE_VERIFY_FAILED`，旧库重启后基线业务事实一致。PG 18→19 保留 5 次原服务写入，PG 19→19 保留 2 次。切换后的新写入在强杀重启后仍可读。
- 3 平台 × 3 恢复分支：以恢复点 T0 为准，正常副本与中断后恢复副本均在解冻前逐修订复算正文。缺独立流水的 10 微单位继续冻结。安装包、升级及恢复记录位于回归归档的 `supplement/`，修复后同版全验另列。
- 两次分发的 Linux 包逐字节一致；macOS 压缩头时间戳不同，解压后的 tar 均为 SHA-256 `9e4cd820942a4aa5542e443debbf81731614e2d214fc3a905a42e2ccb82521e5`。三平台各自程序清单均未改变；不宣称 macOS 压缩包可逐字节复现。

# M1 人工交付候选 · 核销与实操

**Done · M1-07 · 2027-01-01 UTC。** 按[计划 v1.8](../../plans/SIDDHI_PROJECT_PLAN.md)核销本阶段范围，不代表 S06、S13、S17 跨期全量通过。 Linux x86_64、Node 26.11.1、pnpm 12.10.1、PostgreSQL 19.0.0、Chromium。集成与实现：本次 Codex 编码会话；独立代码复核：未参与实现的审查会话。Playwright 以甲、乙、丙独立会话执行；CheckDelivery、CheckWriter、CheckActions、CheckSession 分别复核交付、编辑、工作台与保存流程。记录的是实际程序结果，不代表用户签名。

[PR #6](https://github.com/aawai/siddhi/pull/6) 候选 `12fef5d793160c03142e8dbc34117eaa45668982` 与 main `a482bcdac0a3e0cc0e971da8a46d93ca48519a4a` 同树；[合入前](https://github.com/aawai/siddhi/actions/runs/53001977913)、[主线](https://github.com/aawai/siddhi/actions/runs/53002803595) CI 均通过。

## 从干净环境复核

候选版本以该次 PR 的 head SHA 和合入后的 main SHA 为准，见 PR 检查记录。取同一修订，按[安装说明](../../../README.md)使用非 root 账号，先安装依赖和浏览器，再断开外网。测试使用独立临时目录，不读取业务数据、模型凭据或已有 PG 实例。

```sh
pnpm install --frozen-lockfile
pnpm pg:install
pnpm exec playwright install chromium
pnpm check && pnpm build && pnpm test:unit && pnpm test:integration && pnpm test:pg && pnpm test:e2e
```

新演练用**全新的空目录**。接续既有演练时改用宿主记录的原 `SIDDHI_DATA`、`SIDDHI_E2E_ROOT`，跳过两个 `mktemp`，不要重复启动。原进程在前台时用 Ctrl+C，受管时先通过宿主服务管理器停止，确认退出后再用同一套变量执行备份、验证或重启。只在可丢弃的副本上演练恢复。同一终端按以下方式启动构建版，后续重启保留变量。服务端与管理命令禁止外连 TCP，数据库使用实例私有 Unix Socket。浏览器使用无扩展的独立配置，离线或仅放行本机，在 Network 面板保留请求并核对来源，不导出含 Cookie、口令、邀请码或正文的原始档案。

```sh
umask 077
export HOST=127.0.0.1 PORT=3080
export SIDDHI_DATA="$(mktemp -d)" SIDDHI_E2E_ROOT="$(mktemp -d)"
unset SIDDHI_ORIGIN SIDDHI_MODEL_URL SIDDHI_MODEL_KEY SIDDHI_MODEL_HTTP_ORIGIN
local_node() { node --import ./tests/support/loopback.ts --import ./scripts/offline.ts --import reylo/register "$@"; }
local_node src/main.ts
```

打开 <http://127.0.0.1:3080>。只用本机测试资料，不要接入生产系统。甲创建本机账号，甲乙各自操作独立浏览器配置，丙为仅获团队权限的第三个隔离身份。每次切换角色可点“检查更新”；除专门留作旧版验证的标签页外，先核对当前依据。

1. **S01，先做个人路径。** 甲不建项目，点“记一件事”，录入“把帮助页的『帐户』改为『账户』”，提交处理结果，双击确认再刷新。核对只有一次签署。另建一条带说明的事项，从筛选后的列表打开并展开为标准事项。核对链接、正文、操作记录，返回后核对筛选与焦点。
2. **S02，共用准备，分别建两个事项。** 甲建团队、私有项目，邀请乙进入项目，丙只加入团队。甲在项目“写文档”，输入“保存超时后如何处理”并保存；选中这一句，用“选区提问”指定乙答复。乙答复后甲确认决定“先核对原操作”，起草约定，执行人乙、验收人甲，只交处理规范，不改代码，不允许重复创建。按[计划 §2.3](../../plans/SIDDHI_PROJECT_PLAN.md#23-贯穿各批次的同一件事)录入三条必需条件：AC1 查原操作且文档仅一份；AC2 有新编辑保留并比较、无新编辑读取新版；AC3 撤权后禁止重试和显示正文。保存草案、提交确认、固定 A1、指派给乙。乙补充答复不应替换决定。两次都核对原文回跳，并用丙访问事项和原文历史链接，正文均应不可见。
3. **第一件：验证失败。** 乙提交仅说明先查原操作及撤权的 V1，填写改动位置和落地证据。记录 AC1 和 AC3 通过，尝试送验；再记录 AC2 未通过并再次送验。两次均应被拒，仍在进行中，无轮次、退回或签署。分别留屏。
4. **第二件：通过后退回。** 乙的 V1 把 AC2 写成“远端变化时保留内容并核对版本”，逐条记录自验通过及证据，送验。甲保留一个显示“验收通过 V1”的旧页，另页针对 V1 填写理由“未区分有无新编辑”并退回。乙补全两条分支，提交 V2、重新逐条记录和送验。甲在旧页尝试签 V1，须提示依据已变；另页比较 V1 和 V2，核对三项证据后签 V2。刷新后仅 V2 被认可及交付，历史中 V1、退回理由、原证据和两轮均在。
5. **S17 / S13，限本次临时安装。** 留存深链和一个未用邀请，正常停服（Ctrl+C），用同一命令重启核对签署。再次停服，用 `local_node scripts/admin.ts backup` 备份，记录实际数量。按[备份与恢复](../../../README.md#备份与恢复linux)执行，命令中将 `pnpm admin` 换成 `local_node scripts/admin.ts`；先 verify，再对这份专用演练数据 restore。核对安全模式重启仍拒绝写入，逐项复核后 resume；不把整份授权照抄回去。旧会话、旧邀请应失效，旧标签页不能补发恢复点后的创建操作；同一人重新登录后核对两版正文、证据、退回和签署。记录共存实例的启动时间及已有会话是否保持。各进程停服后检查 `$SIDDHI_E2E_ROOT/server-network-*.json` 的 tcpAttempts 均为 0。

**交回记录**：每条写明包号 / 场景、候选 SHA、平台、操作及复核身份、前置证据、实际输入与动作、预期和实得、不同事项的脱敏标识、修订、条件、轮次、审计对照、实屏、网络计数、启停及恢复结果、失败与阻塞、复测结论和核验时间。原始资料留在受控位置，只提交脱敏索引。缺少必需的实测或复核证据则保持 Partial，不开放后续依赖。

## 工作包与技术证据

前置：[M1-01](https://github.com/aawai/siddhi/pull/1) → [M1-02](https://github.com/aawai/siddhi/pull/2) → [M1-02b / 02a](https://github.com/aawai/siddhi/pull/4) → [M1-03](https://github.com/aawai/siddhi/pull/5)。[契约与迁移](../../contracts/M1-manual.md)是前后端共用基准。已有安装的迁移先验证备份；失败不开放写入，正式写入后优先前向修复，不用旧数据覆盖新工作。

| 包 / 场景        | 前置与实现定位                                                                                                                                                                               | 技术演练实得及可复核反例                                                                                                                                                                                                                                                                                                 |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 公共前置 / S06   | [M1-03 基线](https://github.com/aawai/siddhi/commit/f3dcb73e4b80c509426979a35d85ff48a05c1a1d)；[查单与入口](https://github.com/aawai/siddhi/commit/3652dd6c65a2665cbb2e15405f1637fa5af738dc) | [保存](../../../tests/e2e/save-recovery.spec.ts)、[身份与撤权](../../../tests/e2e/bound-session.spec.ts)、[事务反例](../../../tests/integration/documents.test.ts)：已提交只读回，在途不重发，确认未提交仅同一快照可重试；丢失快照、超时、404、换人、换代和撤权不盲目重建。                                              |
| M1-04 / S01      | M1-03、公共前置及下方默认界面对照；[个人路径](../../../tests/e2e/quick.spec.ts)                                                                                                              | 未建项目完成快速事项；展开不另建，保留位置、筛选和焦点。[无结果与双签拒绝](../../../tests/integration/items.test.ts)。                                                                                                                                                                                                   |
| M1-05 / S02、S06 | M1-03、公共前置及下方默认界面对照；[编辑器](../../../tests/e2e/document-editing.spec.ts)                                                                                                     | 显式保存、输入法、撤销、Markdown 与选区，重复块消歧、旧 ID 不复用。自动保存和跨重开草稿尚未开放。                                                                                                                                                                                                                        |
| 入口合流 / S02   | M1-04、05；[原文往返](../../../tests/e2e/entrypoints.spec.ts)                                                                                                                                | 从已保存的选区建事，回到[原修订选区](source-selection.png)和原队列；重选经历史返回保留操作，撤权后不展示正文。                                                                                                                                                                                                           |
| M1-06 / S02      | 入口合流；[双人交付](https://github.com/aawai/siddhi/commit/b14eeb90f3d713e7675e2285dfa237347a000b88)；[真实浏览器](../../../tests/e2e/delivery.spec.ts)                                     | AC2 缺证、失败两次 422，[未生成轮次](delivery-rejected.png)。另一事项 [V1 待验](delivery-review.png)，人工角色退回后[比较两版](delivery-diff.png)，旧页 409，只[签署 V2](delivery-signed.png)。[权限与替换](../../../tests/integration/basis.test.ts)、[旧证据和同稿拒绝](../../../tests/integration/delivery.test.ts)。 |
| M1-07 / S13、S17 | M1-06；[演练入口](https://github.com/aawai/siddhi/commit/9406e302a43d16be49fb25b1ffdfcb422656c664)；[构建版隔离恢复](../../../tests/recovery/restart.spec.ts)                                | 真实停服、重启、备份、验证、切换、复核，核对[恢复后历史](recovered-history.png)及[共存实例](../../../tests/support/witness.ts)；下列数量仅对应这次隔离样本，不是人工脚本应硬编码的计数。                                                                                                                                 |

## 复用与实屏对照

两个上游均由项目所有者授权移植和修改，未沿用旧账号、数据库、会话或模型权限。以相同保存规范、1280 × 800 视口及默认缩放比较阅读区；窄窗另测 390 × 844。以下按实屏、键盘操作与真实保存结果对照。

- **C11 / S02、S06**：[Searcher 固定来源](https://github.com/aawai/searcher/tree/cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a/web/src/features/documents)的 editor-content、document-find、document-replace 适配至[编辑器导航](../../../web/src/documents/editor/navigation)。保留现有 Milkdown 编辑层，补入大纲、文字统计、保护范围和替换预览，避免引入第二个编辑器。沿用冻结请求与核对分流，不照搬个人存储或“未查到即重发”；改用悉地块 ID、授权和回执。
- **C12 / S02**：[spec-clarify 0.9.3](https://github.com/aawai/spec-clarify/tree/6f157faf45236bd20b9073aba4c92927fab8a034)（[Apache-2.0](https://github.com/aawai/spec-clarify/blob/6f157faf45236bd20b9073aba4c92927fab8a034/LICENSE)）仅取 review-answers、apply 的答复不代决策、过期重审、逐条落地及原文对照规则；旧状态不能表达当前的候选、授权和签署，不引入旧 CLI、服务或在线状态。
- **C15 / S01、S02**：[Searcher 标准长文](searcher-standard.png) → [悉地长文](standard-editor.png)，[上游阅读设置](searcher-standard-settings.png) → [悉地空间设置](settings.png)。保留 240px 导航尺度、680px 阅读行宽、正文 14px / 1.65、标题 22px、26px 工具按钮。与上游桌面窗口不同，网页用全高纸面和常驻工作空间，显示范围、显式保存与原文回跳；设置对照控件层级，不是已实现阅读偏好。另见[工作台](quick-workbench.png)、[深色窄窗](mobile-quick-workbench.png)、[窄窗交付](mobile-delivery.png)。[外观变量](../../../web/src/style.css)仅启用标准风格；另两种风格依原计划分期。Inter、Noto Sans SC（OFL-1.1）和 Lucide（ISC，含 Feather 声明）本地加载，构建输出 licenses.txt。

## 自动化演练结果

源码 [3fd3ee1512](https://github.com/aawai/siddhi/commit/3fd3ee1512a63e1e45343f7804bea062734ec084)。技术核销按上面的六个命令执行；检查和构建通过，单元 9、集成 16、PG 40、浏览器 91 项全部通过，无跳过。实屏取构建入口，时间和测试账号只属于本批隔离安装。主线合入提交及重跑结果以 PR 和同修订的 Siddhi CI 为准。

**出站记录**（浏览器同源 HTTP / WebSocket；各行多次脚本按测试执行顺序排列）。开发版包含 Vite 模块和热更新，不是业务写入计数。非同源请求和套接字均为 0；应用和管理进程共 13 份网络计数，外连 TCP 尝试均为 0。见[浏览器记录](../../../tests/support/traffic.ts)、[服务器限制](../../../tests/support/loopback.ts)与[计数校验](../../../scripts/e2e.ts)。

| 场景                                        | 构建版                             | 开发版                                 |
| ------------------------------------------- | ---------------------------------- | -------------------------------------- |
| S01 个人路径与重开                          | 56 / 0、50 / 0                     | 144 / 2、138 / 2                       |
| S02 缺证/失败、来源变化、落地回执、退回再签 | 226 / 0、209 / 0、262 / 0、346 / 0 | 728 / 10、654 / 8、777 / 11、1112 / 16 |
| S13 / S17 启停与恢复                        | 91 / 0                             | 仅构建入口                             |

**启停与恢复**：就绪 → 停服备份 → 原目录重启、读回深链 → 停服 → 隔离 verify、restore → 两次独立启动均保持恢复隔离（业务 503）→ 宿主复核、一次性凭据、resume → 启动重登 → 停服。核对 1 份文档、2 个候选、6 条验证、2 条签署记录（V1 退回、V2 认可）、19 条事项审计。切换前目录权限 0500；旧会话 401、未用邀请 422、未重新批准的丙登录 401、同账号旧页核对返回 EPOCH_CHANGED，恢复后新增创建请求 0。独立 PG 的启动时间、会话与临时表保持不变。

**复审与复测**：四轮实现后复核覆盖了手工交付、保存会话、编辑器和工作台。修复同一会话查单排队、刷新或换人时的旧请求、源码窗口与远端更新竞态、重复段落错绑、链接及软硬换行往返、过期选区与答复人、同页草稿和退回理由丢失。补测交付纠错、只改回执、旧证据和答复乱序、原样重交、签署与退回的不同要求。[旧库迁移反例](../../../tests/pg/evidence-upgrade.test.ts)重放实际迁移。重选脚本曾在开发和构建入口都因问题框定位超时，改用真实文本框的可访问名称，保留草稿、指定人 ID 及过期基准断言。连续链接曾在浏览器的可访问树中被加粗拆为三段；保留 Markdown 连续片段并调整外层标记顺序后，保存、重新打开与键盘可访问名称一起核验。修复后由未参与实现的审查会话分别复核，未报告新的确定性阻塞。

附加诊断：React Doctor 针对本次变更扫描 88 个源码文件，0 错误，15 项提示。工作台异步更新已有取消检查，成员选择器由调用方的原生 label 标记，浏览器按可访问名称完成操作。事务内至多两条约定共用同一连接，短字段列表与 Markdown 换行排除项未为消除告警额外建索引。其余为组件复杂度和混合导出提示；未禁用规则。

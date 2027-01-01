# M4-04 · 三套外观与输入状态（S19）

实测时间 2027-01-01T09:43:17Z，候选 [4ecaa4f9003e](https://github.com/aawai/siddhi/commit/4ecaa4f9003eb408e4e99ce9461f8673fa730f02)，Linux x86_64，Chromium 161.0.8219.4。生产构建、本地数据库和独立浏览器会话；桌面 1440×900、窄窗 390×844。四种组合均跟随系统、切换明暗、刷新、关闭动效并轮换三套外观。只覆盖这两种视口的 Chromium，不作其他浏览器或触屏设备承诺。

## 对照与取舍

- [Searcher 标准原图](../m1/searcher-standard.png)与[工作台原图](../m2/clarify-source/queue-light.png)见前两批。标准沿用浅底、克制强调和页内层级；工作台保留紧凑的队列、原文和操作栏，窄窗改为分步返回，不引入两套业务状态。两者的入口、权限、快捷键和草稿协议不变。
- C11 / S19：按项目所有者授权，对照 [Searcher cd5f95efd3e5](https://github.com/aawai/searcher/tree/cd5f95efd3e5ff2d879d3cd89dcdb6feb4ce7d5a) 的[窗口与队列](source/searcher-workspace.png)、[黑白反选和信号色](source/searcher-comparison.png)、[代码和表格](source/searcher-pixel-code.png)。移植 retro.css 的直角轮廓、信号红、反白和 16 格图标轮廓，使用已有语义控件及 CSS 遮罩，补入本项目操作图形。长文、证据差异和输入框保持标准正文字形，未复制独立窗口框、拖拽区或设置存储。
- [字体授权](../../../web/public/Siddhi-Pixel-OFL.txt)：@fontsource/fusion-pixel-12px-proportional-sc 5.3.1，SIL OFL 1.1。派生子集改名 Siddhi Pixel SC，不用保留名称；仅在短标签与标题启用。子集源 WOFF2 SHA-256 `043eae5e616b0d1e75dc746d3d687b4413f9f1c70c1a09bc4ebb705ef1cc8e32`，输出 774 字形、25,872 字节，SHA-256 `548255f5dc20bd55babede9adf63d7831072c3dfd58903767ae523f3364910b2`。未包含的字走本地中文正文回退。浏览器先核对随包字体响应、实际字库加载和字体族，再断网反复切换及撤销；不是断网首次安装承诺。

## 实屏

[操作位置、可达性和页面状态](appearance.json) 中 png 记录的是原始文件名，screens/ 下为同名无损 WebP（逐像素对照原图）。

| 页面       | Searcher 标准                                                                                                                                                                                                                 | spec-clarify 工作台                                                                                                                                                                                                       | Searcher 像素                                                                                                                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 工作台     | [桌浅](screens/1440x900-light-standard-dashboard.webp) · [桌深](screens/1440x900-dark-standard-dashboard.webp) · [窄浅](screens/390x844-light-standard-dashboard.webp) · [窄深](screens/390x844-dark-standard-dashboard.webp) | [桌浅](screens/1440x900-light-clarify-dashboard.webp) · [桌深](screens/1440x900-dark-clarify-dashboard.webp) · [窄浅](screens/390x844-light-clarify-dashboard.webp) · [窄深](screens/390x844-dark-clarify-dashboard.webp) | [桌浅](screens/1440x900-light-pixel-dashboard.webp) · [桌深](screens/1440x900-dark-pixel-dashboard.webp) · [窄浅](screens/390x844-light-pixel-dashboard.webp) · [窄深](screens/390x844-dark-pixel-dashboard.webp) |
| 事项       | [桌浅](screens/1440x900-light-standard-item.webp) · [桌深](screens/1440x900-dark-standard-item.webp) · [窄浅](screens/390x844-light-standard-item.webp) · [窄深](screens/390x844-dark-standard-item.webp)                     | [桌浅](screens/1440x900-light-clarify-item.webp) · [桌深](screens/1440x900-dark-clarify-item.webp) · [窄浅](screens/390x844-light-clarify-item.webp) · [窄深](screens/390x844-dark-clarify-item.webp)                     | [桌浅](screens/1440x900-light-pixel-item.webp) · [桌深](screens/1440x900-dark-pixel-item.webp) · [窄浅](screens/390x844-light-pixel-item.webp) · [窄深](screens/390x844-dark-pixel-item.webp)                     |
| 长文编辑器 | [桌浅](screens/1440x900-light-standard-editor.webp) · [桌深](screens/1440x900-dark-standard-editor.webp) · [窄浅](screens/390x844-light-standard-editor.webp) · [窄深](screens/390x844-dark-standard-editor.webp)             | [桌浅](screens/1440x900-light-clarify-editor.webp) · [桌深](screens/1440x900-dark-clarify-editor.webp) · [窄浅](screens/390x844-light-clarify-editor.webp) · [窄深](screens/390x844-dark-clarify-editor.webp)             | [桌浅](screens/1440x900-light-pixel-editor.webp) · [桌深](screens/1440x900-dark-pixel-editor.webp) · [窄浅](screens/390x844-light-pixel-editor.webp) · [窄深](screens/390x844-dark-pixel-editor.webp)             |
| 原文复核   | [桌浅](screens/1440x900-light-standard-review.webp) · [桌深](screens/1440x900-dark-standard-review.webp) · [窄浅](screens/390x844-light-standard-review.webp) · [窄深](screens/390x844-dark-standard-review.webp)             | [桌浅](screens/1440x900-light-clarify-review.webp) · [桌深](screens/1440x900-dark-clarify-review.webp) · [窄浅](screens/390x844-light-clarify-review.webp) · [窄深](screens/390x844-dark-clarify-review.webp)             | [桌浅](screens/1440x900-light-pixel-review.webp) · [桌深](screens/1440x900-dark-pixel-review.webp) · [窄浅](screens/390x844-light-pixel-review.webp) · [窄深](screens/390x844-dark-pixel-review.webp)             |
| 暂存答复   | [桌浅](screens/1440x900-light-standard-staged.webp) · [桌深](screens/1440x900-dark-standard-staged.webp) · [窄浅](screens/390x844-light-standard-staged.webp) · [窄深](screens/390x844-dark-standard-staged.webp)             | [桌浅](screens/1440x900-light-clarify-staged.webp) · [桌深](screens/1440x900-dark-clarify-staged.webp) · [窄浅](screens/390x844-light-clarify-staged.webp) · [窄深](screens/390x844-dark-clarify-staged.webp)             | [桌浅](screens/1440x900-light-pixel-staged.webp) · [桌深](screens/1440x900-dark-pixel-staged.webp) · [窄浅](screens/390x844-light-pixel-staged.webp) · [窄深](screens/390x844-dark-pixel-staged.webp)             |
| 版本差异   | [桌浅](screens/1440x900-light-standard-diff.webp) · [桌深](screens/1440x900-dark-standard-diff.webp) · [窄浅](screens/390x844-light-standard-diff.webp) · [窄深](screens/390x844-dark-standard-diff.webp)                     | [桌浅](screens/1440x900-light-clarify-diff.webp) · [桌深](screens/1440x900-dark-clarify-diff.webp) · [窄浅](screens/390x844-light-clarify-diff.webp) · [窄深](screens/390x844-dark-clarify-diff.webp)                     | [桌浅](screens/1440x900-light-pixel-diff.webp) · [桌深](screens/1440x900-dark-pixel-diff.webp) · [窄浅](screens/390x844-light-pixel-diff.webp) · [窄深](screens/390x844-dark-pixel-diff.webp)                     |
| 偏好设置   | [桌浅](screens/1440x900-light-standard-settings.webp) · [桌深](screens/1440x900-dark-standard-settings.webp) · [窄浅](screens/390x844-light-standard-settings.webp) · [窄深](screens/390x844-dark-standard-settings.webp)     | [桌浅](screens/1440x900-light-clarify-settings.webp) · [桌深](screens/1440x900-dark-clarify-settings.webp) · [窄浅](screens/390x844-light-clarify-settings.webp) · [窄深](screens/390x844-dark-clarify-settings.webp)     | [桌浅](screens/1440x900-light-pixel-settings.webp) · [桌深](screens/1440x900-dark-pixel-settings.webp) · [窄浅](screens/390x844-light-pixel-settings.webp) · [窄深](screens/390x844-dark-pixel-settings.webp)     |

侧证：[窄窗键盘提交放大两倍](screens/390x844-dark-zoom.webp)、[原生弹窗](screens/1440x900-light-pixel-dialog.webp)、[风险文字](screens/390x844-dark-pixel-risk.webp)、[删除](screens/1440x900-dark-pixel-deleted.webp)、[插入](screens/1440x900-dark-pixel-inserted.webp)、[逐条回执](screens/390x844-dark-standard-receipts.webp)。放大视野本身不等于重排，另作控件命中和实际提交验证。

[测试程序](../../../tests/lab/appearance.ts)与[浏览器回归](../../../tests/e2e/m2-shell.spec.ts)：中文合成期间推迟换肤；组合结束后保留文字、原文选区、焦点、撤销、暂存及所选版本。重载后恢复 92,245 字节加密草稿，三套外观均未误写，服务端仍为修订 1。批量复核两条从发起到响应 111.80 ms、到两份回执可见 119.63 ms；仅为该轮个例，不计入正式压力基线。四组无外部请求或页面错误。

复现：安装固定依赖、PG 和 Chromium 后，运行 `pnpm build`，再运行 `node --import ./scripts/offline.ts --import reylo/register tests/lab/appearance.ts /absolute/proof`。附加回归 `pnpm test:e2e tests/e2e/m2-{journey,reviews,drafts,shell}.spec.ts`，覆盖中文短词、原文回跳、归档、配额和中断续传。

## S19 正式基线 · Done

[冻结候选 2087273f9f40](https://github.com/aawai/siddhi/commit/2087273f9f40f1f030c85b6737d79fa426e2548a) · [正式运行](https://github.com/aawai/siddhi/actions/runs/53131560814) · [原始包](s19.tar.gz) · [自动化身份与独立复核](https://github.com/aawai/siddhi/pull/14#issuecomment-8280289831)。复现入口为[专用工作流](../../../.github/workflows/scale.yml)中的 [ci.sh](../../../scripts/scale/ci.sh)，仅 `formal-gh-1` 列入判定。原始包 SHA-256 `286537e96aea42e55a45689055ab5cd3aa2981bbf255e8350f6114f7895c40cc`；含请求、主机记录、冷态、预热、逐个原始样本、RSS 和中断记录，也保留三次小样本检查。

- 冻结 SHA-256 `8e33b6614d0293d47269a1f784e412dbec0b540cde2b96084b10a3b47974ee8c`。FreezeMetrics44 与 FreezeTransfer44 在开跑前分别核对 27 份输入，结束后独立复算各自专项。API 构建 `sha256:d5f68c37e1ac739b24ba9021fc7f2e76a2be7883bc14a75fec917128ef1f2e15`，记录区间 2027-01-01T11:24:13.356Z～2027-01-01T11:36:19.382Z。50 人，10,000 事项，10 份独立文档，保存正文 102,400 字节，种子、权限、检索词、PG 设置和构建环境见包内 reference.json 与 api/environment.json。
- Ubuntu 26.04，Linux 7.0.0-1024-azure x86_64，AMD EPYC 7763，Node 26.11.1，PG 19.0。按事前确认的环境，客户端、服务使用独立 systemd 服务、cgroup、网络命名空间和 veth，共享 CPU 0～3，不是两台物理机。服务含 PG 限 8 GiB、禁用交换，20 次 RTT 最大 0.032 ms。ext4；SSD 依据为托管规格，虚拟设备 ROTA=1，未核验物理介质。
- [首次冒烟](https://github.com/aawai/siddhi/actions/runs/53120897838)发现代理半关闭处理过早断开；修正后[第二次](https://github.com/aawai/siddhi/actions/runs/53121347181)和[冻结版](https://github.com/aawai/siddhi/actions/runs/53131267458)均通过。小样本与 M2 的初测均不代替正式结果。未调整阈值。

### API（毫秒）

各项重启后首次请求单列，通知按提交到收件人可见计算；其首个 GET 另计 51.839 ms。各预热至少 60 秒，再按 10 个会话各 100 次、每轮排序第 950 位独立判定。7 次冷态、840 次预热、21,000 次热态无失败或缺样。保存修订连续，3,121 个通知目标序号连续且无重复。

| 指标           |   冷态 |  P95 ① |  P95 ② |  P95 ③ | 上限 | 结论 |
| -------------- | -----: | -----: | -----: | -----: | ---: | ---- |
| 列表首屏 50 条 |  65.86 |  27.56 |  19.32 |  18.78 |  300 | 通过 |
| 普通详情       |  38.49 |  31.65 |  28.94 |  28.18 |  300 | 通过 |
| 中文单字       |  48.51 |  86.05 |  83.95 |  93.26 |  500 | 通过 |
| 中文双字       |  37.61 |  68.02 |  62.39 |  61.27 |  500 | 通过 |
| 混排           |  35.85 |  49.04 |  46.55 |  46.31 |  500 | 通过 |
| 文档保存       |  63.93 | 196.18 | 186.66 | 193.88 |  500 | 通过 |
| 通知可见       | 413.55 | 469.95 | 496.03 | 544.46 | 2000 | 通过 |

### 单路 500,000,000 字节（MiB）

六次独立传输均按 100 ms 采样，合计 2,359 份进程 RSS 记录，每次以前 30 秒 300 个样本的中位数为基线，按峰值减基线，不抹掉负数。最大增量 18.715 MiB，小于 128 MiB。每次两端 SHA-256 一致。

| 轮  | 方向 | 空闲中位 |   峰值 |   增量 | 判定 |
| --- | ---- | -------: | -----: | -----: | ---- |
| 1   | 上传 |   331.14 | 276.29 | -54.85 | 通过 |
| 1   | 下载 |   256.65 | 263.86 |   7.20 | 通过 |
| 2   | 上传 |   256.86 | 275.58 |  18.71 | 通过 |
| 2   | 下载 |   276.14 | 278.75 |   2.61 | 通过 |
| 3   | 上传 |   275.69 | 279.47 |   3.78 | 通过 |
| 3   | 下载 |   274.70 | 275.96 |   1.27 | 通过 |

另一次中断，上传从 1,048,576 字节、下载从 65,536 字节续传，最终均为 500,000,000 字节，摘要 `ac169c5e5adb6e205228f35267eb14326abe84164dd8045de037218f818c4977`。重放同回执；共四份输出、四个完整附件、零订单。可用性以本页实屏及[冻结版回归](https://github.com/aawai/siddhi/actions/runs/53131267500)核对；本项不代替十件试用或单列的公网 HTTP 验收。

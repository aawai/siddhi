# M2-03a｜spec-clarify 工作台上游实屏

[上游 spec-clarify 0.9.3](https://github.com/aawai/spec-clarify/tree/6f157faf45236bd20b9073aba4c92927fab8a034)（aawai，[Apache-2.0](https://github.com/aawai/spec-clarify/blob/6f157faf45236bd20b9073aba4c92927fab8a034/LICENSE)）。按计划 §2.3 构造脱敏审核材料，使用原版服务、原版客户端和临时产品账号。未改上游代码、DOM 或样式；只收录浏览器视口 PNG，不分发字体、组件或数据库。这里只给出 §7.1 对照的上游侧，不代表悉地已适配或 AC1～AC3 已通过。

| 视口与操作                 | 浅色                            | 深色                           | 核对点                                                                                                      |
| -------------------------- | ------------------------------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| 1280 × 800，登录后打开 `/` | [队列](queue-light.png)         | [队列](queue-dark.png)         | 默认待处理；AC1、AC3、AC2 三行完整可见，AC1 当前，上一条禁用；中栏第 5 行高亮                               |
| 同一桌面，按 `N` 再按 `C`  | [分栏](split-light.png)         | [分栏](split-dark.png)         | `/items/AC3?status=pending`，2 / 3，原文第 9 行高亮，右侧澄清框获焦                                         |
| 390 × 844，重新访问 `/`    | [队列](narrow-queue-light.png)  | [队列](narrow-queue-dark.png)  | 只显示队列，不保留桌面当前行底色；三个标题都可见                                                            |
| 同一窄窗，点第一行标题     | [详情](narrow-detail-light.png) | [详情](narrow-detail-dark.png) | `/items/AC1?status=pending`，焦点移至标题；上方有返回列表、前后条和页内跳转，原文在审核意见下，输入区需下移 |

实测两种宽度下文档滚动宽度分别为 1280、390 CSS px。截图后，桌面重新从队列打开 AC1，填写「先核对原操作，不再盲目创建。」并点击「提交并继续」：出现「澄清已保存，已跳转下一条」，进入 AC3，待处理 3 → 2、已澄清 0 → 1。另一次独立空库从窄窗详情改回桌面，用 `Ctrl+Enter` 保存后仍观察到 AC1 地址，重新登录可见待处理 2、已澄清 1；不据此认定快捷提交一定自动跳转。

其余键位据上游 `README.md`「工作台功能与快捷键」记录，未逐键实测：`/` 搜索，`J` / `K` 移动、`Enter` 打开，`P` / `N` 上一条 / 下一条，`[` 收放桌面队列，`C` / `R` 聚焦澄清或评论 / 评论，`Ctrl+K` 或 `⌘K` 快速跳转，`?` 帮助。区分键盘游标、当前条目与输入焦点，不应用全局单键抢占编辑。

## 便于同视口对照的尺度

- **布局**：浅色桌面实测队列 / 审核上下文 / 处理区宽 360 / 560 / 360 px。中栏内边距上、左右、下为 24 / 36 / 72 px，正文与原文框同宽 488 px；右栏为 24 / 24 / 64 px。两区分开滚动。右栏宽度规则 `clamp(360px, 26vw, 440px)`；≤1279 px 处理区移到上下文下方，≤960 px 队列和详情单页切换。
- **密度**：单行标题的队列项高约 92.2 px，内边距顺时针 12 / 14 / 12 / 16 px，内部纵向间距 5 px，底线 1 px。当前标题字号 / 行高 14 / 20 px、字重 600；详情标题 22 / 30.36 px、600，意见正文 15 / 26.25 px、415，样本段落外边距 0。字体栈以 Inter Variable 起首，中文优先 PingFang SC、Noto Sans SC Variable，编号和行号等宽栈以 JetBrains Mono Variable 起首。控件基础间距 0.25rem，圆角 3 px。
- **层次与反馈**：中性色均为 `oklch(L 0 0)`，下列 L 为浅 / 深：主墨 11% / 95%，正文 18% / 89%，次级墨 `ink-3` 46% / 69%，主面 100% / 13%，队列及处理面 97.2% / 17.8%，细线 89.5% / 27%，悬浮面 93.8% / 23%。当前行主面加左侧 3 px 墨条，键盘活动项内收 2 px 实线；输入焦点有墨色边与外圈。高严重度有红底文字，未澄清用点加文字，引用行以琥珀色底、左线及行号定位，不能只移植配色。
- **来源定位**：`src/web/routes/triage.ts`（队列、对照、提交后选项），`src/web/client.ts`、`src/web/client/{split-pane,ref-preview,drafts,theme}.ts`（交互），`src/web/styles/{base,triage,responsive}.css`（语义色、字阶、分区、断点）。导入解析另看 `src/index.ts`、`src/review/model.ts`，不要把上游已澄清等同悉地验收。实际移植代码时另保留适用许可、归属和修改声明。

## 最小复现

Linux x64，Node 26.11.1、npm 12.2.1；独立临时目录内运行，`work` 与 `src` 同级。先将下方三个文件按原样存入 `work`（UTF-8、LF、末尾换行）。仅编译上游客户端，从源码目录执行 CLI，以读取原版 JSX 配置。启动后在另一个终端使用临时账号，结束即停服务、销毁临时库与口令。

```sh
rev=6f157faf45236bd20b9073aba4c92927fab8a034
mkdir -p src home tmp
run() { env -i HOME="$root/home" TMPDIR="$root/tmp" PATH="$PATH" LANG=C.UTF-8 "$@"; }
root=$PWD
run curl -fsSL "https://codeload.github.com/aawai/spec-clarify/tar.gz/$rev" -o src.tgz
tar xzf src.tgz --strip-components=1 -C src
cd src
run npm ci --ignore-scripts --no-fund --no-audit
run npm run build:client
umask 077
run openssl rand -hex 24 > ../private
run node_modules/.bin/tsx src/cli.ts user add pm --name 产品复核 --role product --password-stdin --config ../work/spec-clarify.config.json < ../private
run node_modules/.bin/tsx src/cli.ts serve --host 127.0.0.1 --port 34873 --config ../work/spec-clarify.config.json
```

本次下载归档 SHA-256：`9b73694dafe2ca6732f525c1605fc25577dad467d0a6d534131e5ab520b5cc2d`。浏览器单独安装 `playwright@1.66.1` 与 `@sparticuz/chromium@158.0.1`，用后者的 `args`、`executablePath()` 启动 Chromium 158.0.8127.0，独立上下文 `zh-CN`、100% 缩放、DPR 1。登录 `http://127.0.0.1:34873/`，上游跟随系统，依次 `page.emulateMedia({colorScheme})` 为 `light`、`dark`；各自按表中顺序 `setViewportSize` 和操作，等待字体就绪、页面过渡完成后 `page.screenshot`，不截长图。窄窗仅调整视口，不模拟手机硬件。

### work/spec-clarify.config.json

```json
{
    "title": "新建文档保存响应丢失",
    "documents": ["save.md"],
    "reviews": [{ "path": "review.md" }],
    "severities": ["高", "中"],
    "database": "data/review.db"
}
```

### work/save.md

```md
# 新建文档保存响应丢失

## A1 重试不能产生两篇文档

AC1 已保存但响应丢失：先核对原操作，不再盲目创建。

AC2 有后续远端修改：本地未再编辑时读取新版；有新编辑时保留草稿并显示冲突。

AC3 访问权发生变化：后续重试和草稿恢复不得泄露已无权查看的内容。
```

### work/review.md

```md
## 保存重试

### AC1 已保存但响应丢失

- 严重度：高
- 文档：save.md
- 相关：AC2、AC3
- 建议：先核对原操作，不再盲目创建。

:5 保存超时后如何确认只创建了一篇文档？请核对请求记录与服务端实际文档数量。

### AC2 有后续远端修改

- 严重度：中
- 文档：save.md
- 相关：AC1
- 建议：本地未再编辑时读取新版；有新编辑时保留草稿并显示冲突。

:7 请分别验证两条时序，并核对重新打开后的正文。

### AC3 访问权发生变化

- 严重度：高
- 文档：save.md
- 相关：AC1
- 建议：重试和恢复草稿前重新校验访问权。

:9 请在另一会话撤权后，检查页面与本地存储是否仍显示原文。
```

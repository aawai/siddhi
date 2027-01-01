# M2-04 · Codex App Server 探针

**结论：可接入 stdio 控制面，尚不能据此承接严格模式或无人值守付费任务。** 实测 Linux x86_64、Node v26.11.1、Git 2.53.0、npm `@openai/codex@0.180.0`（`codex-cli 0.180.0`）。依据 [App Server 协议](https://developers.openai.com/codex/app-server)。本次运行的是真实 App Server、审批、命令执行、会话存储和 Git。回环 HTTP 服务只按固定顺序发 Responses SSE 帧或拒绝请求，没有模型、上游、真实密钥或计费；`gpt-5.2` 只是请求字段。不是 S07～S10 联验或真实推理记录。

## 复现

在仓库根目录用 Bash 执行。需要 `/bin/bash`、Git、Node 26、npm，`/var/tmp` 可写、可执行。只有安装阶段需要访问 npm；不要传入现有 Codex 配置。脚本会检查确切版本和审批命令，其他平台或版本的差异应先复核，不能放宽匹配后自动批准。

```bash
(
  set -eu
  umask 077
  script=$PWD/scripts/probes/codex.mjs
  d=$(mktemp -d /var/tmp/siddhi-codex.XXXXXXXX)
  trap 'rm -rf -- "$d"' EXIT
  cd "$d"
  mkdir home tmp
  clean() { env -i HOME="$d/home" TMPDIR="$d/tmp" PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" "$@"; }
  clean npm install --prefix "$d" --ignore-scripts --no-fund --no-audit @openai/codex@0.180.0
  clean node "$script" "$d/node_modules/.bin/codex"
)
```

[可执行探针](../../scripts/probes/codex.mjs) 另建私有 HOME、CODEX_HOME、TMPDIR 和无远程的临时 Git 仓库，提交 `sample.txt`（`before` 加换行）。指定 `model_provider=loopback`、`wire_api=responses`、回环随机端口 `/v1`、仅本次使用的非凭据标记，禁用搜索、更新检查和请求/流重试；常规 HTTP(S) 代理指向本机不可用端口，回环除外。子进程使用白名单环境，不载入个人登录配置。审批会放行一次在只读沙箱外运行的固定命令，因此不能替换为不可信输入，也不能把本探针当作 OS 隔离证明。

## 实测记录与判据

1. `codex app-server --stdio --forced-login-method api`，逐行 JSON RPC，`initialize → initialized → thread/start`，指定临时 cwd、`read-only`、`on-request`、`loopback`。两个负例分别传订阅身份、非零预算；**探针自己的派发规则**均拒绝，RPC 序号不变且回环请求数为 0。不是 Codex 原生预算控制，也没有尝试登录订阅账号。
2. 两次 `turn/start` 的输入均为 `Change before to after in sample.txt`。回环第 1、3 请求返回 `exec_command`（关闭登录 shell，显式请求 `require_escalated`），第 2、4 请求只返回固定文本结束该轮。实收 `item/commandExecution/requestApproval`，核对线程、轮次、工作目录、完整命令 `printf 'after\n' > sample.txt` 的 Bash 包装和文件原值，以服务端请求 ID 返回 `result.decision`。按 `itemId` 关联 `item/completed`：`decline → declined`，文件仍为 `before`；`accept → completed`，文件变为 `after`。两轮 `turn/completed` 都是 `completed`，所以不能拿轮次成功代替动作批准。此配置实际提供 `exec_command`，未提供 `apply_patch`；未验证 `fileChange` 审批。
3. 第 3 轮输入 `Wait`，请求 5 只发 `response.created` 并保持连接。按 `threadId + turnId` 调 `turn/interrupt` 得 `{}`，随后 `turn/completed.status=interrupted`，回环响应连接关闭。中断回执不等于已撤销外部副作用或已停止计费。
4. 关闭 stdin，等原进程退出码 0；新进程、新 stdio 重新握手，同一 CODEX_HOME、provider、cwd 用原 `threadId` 执行 `thread/resume`。返回同一线程，轮次状态依次 `completed, completed, interrupted`，包含原中断轮 ID。重新读取 `git diff --binary <基线SHA> --` 与断线前逐字相等，`git status --porcelain` 仅 `M sample.txt`。实际差异如下。恢复的是落盘会话和保留的工作区，不是从聊天记录重建文件，也未验证运行中崩溃续流。

```diff
diff --git a/sample.txt b/sample.txt
index 90be1f3..294186e 100644
--- a/sample.txt
+++ b/sample.txt
@@ -1 +1 @@
-before
+after
```

5. 恢复后发 `Closed gate`，请求 6 返回 HTTP 403，实收 `turn/completed.status=failed`。本次总计 6 次 `POST /v1/responses`，均检查路径、请求模型和回环标记；拒绝轮仅 1 次，未见回环重试。**关口仍收到这一次请求**，证明可配置出口及拒绝传播，不是关 AI 后零新增请求、全机无旁路、强限流或真实 API-Key 可用性的证明。

## M3 接入边界

- 按运行尝试、租约代次、线程、轮次、审批项和参数绑定审批，只放行单次动作；过期、撤权、接回或参数变化后拒绝旧批准。按服务端保存的基线 SHA 核对实际路径，另收集未跟踪文件；此样例只改一个已跟踪文件。简化探针读取 `thread/resume` 的完整轮次时收到弃用提示，正式适配应按版本使用 `excludeTurns` 和 `thread/turns/list` 分页。
- 丢失会话或 provider 不匹配时，不假设可续流；保留基线、未提交补丁、新增文件、审批与事件检查点，核对未知副作用后在新尝试中继续。失联标记停止待核对，迟到结果隔离，不覆盖接回后的编辑。
- 订阅鉴权未证明能强制走受控出口，禁止承接严格任务；预算未知、不可强计量、不可限流或不可强制关停时拒绝严格模式及无人值守付费。S10 严格模式仅交给经 M3-03 验证的受控网关执行器或受同一约束的 API-Key 路径。仅改 `base_url` 或指定 `api` 不足以准入；还需沙箱封堵直连、逐请求核权与预占、网关流水、关停后零新增上游请求及重开不重放的独立证据。

# M2-04 · omp RPC 协议探针

**结论：可做受控接入试验，当前不得领取严格模式任务。** Linux x86_64，omp/19.9.1、Node.js v26.11.1、Git 2.53.0。真实 CLI 接受消息、请求逐次审批、按决定写文件、响应中断；强制断线后可从 Git 取回未提交差异。指定地址能收到主请求与辅助请求，但这不证明其他出口已被封闭。仅验证协议，不是推理、订阅登录、付费或 M3 真实修复验收。

## 复现

在仓库根目录执行，需 PATH 可找到上述工具，无需安装依赖。脚本在私有临时目录建 Git 仓库、独立 HOME 和 `~/.omp/agent/models.yml`，只监听 IPv4 回环随机端口，完成后删除临时数据。不要把工作站账号、代理或 API Key 传进去。

```sh
(
  set -eu
  probe=$PWD/scripts/probes/omp.mjs
  home=$(mktemp -d /var/tmp/siddhi-omp-home.XXXXXXXX)
  trap 'rm -rf "$home"' EXIT
  cd "$home"
  env -i HOME="$home" TMPDIR="$home" PATH="$PATH" node "$probe"
)
```

[脚本](../../scripts/probes/omp.mjs)以 `--mode rpc --no-session --untrusted-project --cwd <临时仓库> --offline --no-tools --tools write --no-title --approval-mode always-ask --model localprobe/fixture` 启动，固定系统消息。`localprobe` 使用 `openai-completions`、`auth: none`、`http://127.0.0.1:<端口>/v1`。本地 HTTP 端只产生固定 SSE 工具指令、挂起请求或拒绝，不运行模型，不代写文件。脚本断言事件、文件内容、退出信号与差异；未完成在 15 秒后强制清理并失败。协议参考：[RPC](https://github.com/can1357/oh-my-pi/blob/main/site/src/docs/pages/build/rpc.mdx)、[自定义模型](https://github.com/can1357/oh-my-pi/blob/main/site/src/docs/pages/models/custom-models.mdx)。

## 实测交互（仅列关键帧）

下表序号只计带工具的 `POST /v1/chat/completions`，模型字段均为 `fixture`。从空仓库提交 `sample.txt`，初值 `base` 加换行；保存该次 HEAD 的 SHA。

| 动作                                                                              | 观察和判定                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 等 `ready(protocolVersion=1)`，发 `prompt(id=p,message="Exercise writes.")`       | `response(p,success=true)`；第 1 个请求末条为 user，声明工具仅 `write`。接受不等于完成。                                                                                                                                                    |
| 第 1 次要求写 `denied`                                                            | `tool_execution_start(write1)` 后 `extension_ui_request(method=select,approval=true,toolCallId=write1)`；按 UI 请求 id 回 `extension_ui_response(value="Deny")`。`tool_execution_end.isError=true`，文件仍是 `base`。拒绝工具没有停止整轮。 |
| 第 2 次要求写 `approved`                                                          | 新审批，选项为 `Approve`、`Approve write for this session`、`Deny`。仅回 `Approve`；`write2` 结束 `isError=false`，磁盘变为 `approved`。                                                                                                    |
| 第 3 个请求不返回数据，发 `abort(id=stop)`                                        | 收到 `response(stop,success=true)`、`prompt_result(p,status=aborted)`；HTTP 端观察到挂起连接关闭。CLI 仍可收下一条消息。不能据此推断上游已停止计算或退款。                                                                                  |
| 发 `prompt(id=blocked,message="Check refusal.")`，第 4 个请求回 HTTP 403          | RPC 先接受，随后 `prompt_result(blocked,status=error,error.httpStatus=403)`。此轮未观察到带工具的重发。                                                                                                                                     |
| 发 `prompt(id=drop,message="Disconnect while pending.")`，第 5 次要求写 `pending` | 已接受且重新询问；不回答 `write5`，对本次独立进程组发 SIGKILL。管道关闭，子进程退出信号 SIGKILL，无正常完成依据。外部 Git 读取仅 `M sample.txt`，没有待批内容。                                                                             |

断线后 `git diff <基线 SHA>` 的实际内容片段：

```diff
@@ -1 +1 @@
-base
+approved
```

**另有 35 个不带工具的请求**，内容以 `What is 17 times 23?` 开头，本地端全部回 403。此为本次计数而非固定协议保证。一次审批、一次 prompt 或一次主请求都不能当作一次模型调用；拒绝辅助请求也没有阻止主请求到达。`--offline` 与指定模型不是网络防火墙。

## M3 接入门禁

- **发起与审批**：分离 stdin、stdout、stderr，持续排空，按换行解 JSON、按 id 关联。未就绪、协议不符或缺终态不得报成功。强制逐次询问，不采用默认放行、全会话授权或仅凭 UI 标题判定。以 `toolCallId` 核对真实参数，绑定目标、版本、费用、期限与授权代次；缺失、变更、超期、接回一律拒绝。未证明所有动作都经此 UI，仍须沙箱、服务端路径门禁及独立推送/建 PR 授权。
- **关停与断线**：先撤写权限、租约和网关许可，停止派发，再中断。`abort` 不是终止 PID；stdin EOF 是正常关闭请求而非强杀。等进程组/沙箱退出、管道排空并核对在途请求，超时由宿主回收；失联标“停止待核对”，不凭旧 PID 或单个回执判停。未验证后台子任务、远端取消或计费结清。
- **续做**：本次 `--no-session` 不保留会话，不宣称可恢复中断轮次。由沙箱外持有基线、授权代次、工作区检查点与交接包，核对已跟踪差异及未跟踪文件后开新会话；缺检查点不得冒充续接。越界整份拒收，旧运行迟到结果隔离，不覆盖接回后的编辑。
- **出口与预算**：本次仅证实可路由和拒绝，未验证硬限流、全出口封闭、订阅绕行防护或关停后零新增。未经证明的订阅或直连路径禁止严格任务；不可强计量或查单时禁止无人值守付费及自动重试。S10 仅交给通过强制网关的执行器或同样受控的 API-Key 路径：隔离节点封闭旁路，主、辅助、重试逐请求在线核权、限额、记账，失联拒发，不降级；以出口日志验证关闭后零新增、重开不补发。未通过 M3-03 和 S10 不放行严格模式。本结论仅支撑双执行器接入，不阻塞人工 Git 与运行控制。

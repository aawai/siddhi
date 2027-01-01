# M5-P 创作探针：单镜修订与调用前询价

**决定：M5-01 先用本地 FFmpeg 处理已获准的镜头素材，ArcReel 不开放派发。** 本次实际验证了本地按 ID 修订、锁定其余镜头、提前列明重封装范围及零供应商费用。ArcReel 无凭据时止于鉴权；以下声明不算已验证的远端能力。探针不替代 M4-05、M5-01 的预览与传输联验，也不核销 S14、S15。

## ArcReel：到达真实 MCP 鉴权边界

在仓库外的空目录中用 `env -i`、私有 HOME/TMPDIR、Python 3.14.4、uv 0.12.23 运行 [ArcReel v1.2.0](https://github.com/ArcReel/ArcReel/tree/00d268569d11877c027b6745683d41a6d8c7bdfc) 的 [RemoteMCPHost](https://github.com/ArcReel/ArcReel/blob/00d268569d11877c027b6745683d41a6d8c7bdfc/server/mcp/remote_mcp.py)，MCP SDK 2.4.1。使用进程内 ASGI，无监听端口、不替换鉴权、不创建令牌。源代码与软件依赖下载之外，不访问外部服务。

- `POST /mcp`，`Accept: application/json, text/event-stream`，无 Authorization，JSON-RPC `initialize` → **401**，`WWW-Authenticate: Bearer realm="mcp"`，`invalid_token / Authentication required`；会话管理器随后关闭。未进入 `tools/list` 或 `tools/call`。这与[官方接入要求](https://docs.arc-reel.com/guide/agent-engines)一致。
- 直接构造真实 [GenerationRequest](https://github.com/ArcReel/ArcReel/blob/00d268569d11877c027b6745683d41a6d8c7bdfc/server/services/media/generation.py) 成功，保留 `unit_ids=['E1S02']`、`force=True`、`storyboard_method='single'` 并得到 `action='storyboard'`。只证明参数可表达，不证明查到镜头、能锁住其余镜头或只改一镜。
- [工具声明](https://github.com/ArcReel/ArcReel/blob/00d268569d11877c027b6745683d41a6d8c7bdfc/server/agent_toolset/media_generation.py)区分 `estimate_generation` 和 `submit_generation`。**未获 ArcReel 报价，非报价为零**；无提交、无模型调用，供应商支出 0 元。不得根据 `force` 推断排他锁或把估价当作扣款上限。

复现：将上述固定版本的 `pyproject.toml`、`uv.lock`、`lib/`、`server/`、`packages/` 和锁定的 [catalog](https://github.com/ArcReel/arcreel-catalog/tree/b032396e88e7333d1bf0637790e16eac64bb2345) 中 `arcreel_catalog_data/`、`catalog.json` 解入同一私有临时目录；在该目录启动 `env -i HOME="$PWD" TMPDIR="$PWD" PATH="$PATH" sh`，仅安装带哈希的锁定二进制依赖：

```sh
uv export --frozen --no-dev --no-emit-workspace --no-emit-package arcreel-catalog-data --no-header --no-annotate -o requirements.txt >/dev/null
uv --no-config venv --python /usr/bin/python3
uv --no-config pip install --require-hashes --only-binary :all: --no-deps -r requirements.txt
PYTHONPATH=packages/arcreel-market-core/src:packages/arcreel-catalog-core/src ARCREEL_DATA_DIR="$PWD/data" .venv/bin/python - <<'PY'
import asyncio, sys
def guard(event, args):
    if event in ('socket.connect', 'socket.getaddrinfo', 'subprocess.Popen'):
        raise PermissionError(event)
sys.addaudithook(guard)
from server.mcp.remote_mcp import RemoteMCPHost, mount_remote_mcp, Starlette
from server.services.media.generation import GenerationRequest
import httpx2 as httpx
print(GenerationRequest(target='storyboards', episode_id=1, unit_ids=['E1S02'], force=True,
                        storyboard_method='single').model_dump(exclude_defaults=True))
async def run():
    host, app = RemoteMCPHost(), Starlette()
    mount_remote_mcp(app, host)
    request = {'jsonrpc':'2.0', 'id':1, 'method':'initialize', 'params':{
        'protocolVersion':'2025-06-18', 'capabilities':{}, 'clientInfo':{'name':'creation-probe','version':'1'}}}
    async with host.run(), httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://localhost') as client:
        r = await client.post('/mcp', headers={'Accept':'application/json, text/event-stream'}, json=request)
        print(r.status_code, r.headers.get('www-authenticate'), r.text)
asyncio.run(run())
PY
```

## 替代实测：本地逐镜渲染，整片重封装

Node.js v26.11.1，FFmpeg / ffprobe 8.0.1-3ubuntu2，libx264。仅用本次原创的移动色块，无人物、外部素材、声音、模型或支付授权。仓库根目录执行：

```sh
probe="$PWD/scripts/probes/creation.mjs"
work=$(mktemp -d)
(cd "$work" && env -i HOME="$work" TMPDIR="$work" PATH="$PATH" node "$probe")
# 在 "$work/takes" 核对两版 JSON、报价、拼接清单、镜头和成片后移除该临时目录。
```

[脚本](../../scripts/probes/creation.mjs)在每版首次渲染前写 `vN.quote.json`，完成后写 `vN.json`，其中有 ID、色彩、纵坐标、起止依据、文件版本和 SHA-256。费用仅指外部供应商收费：全部由本地滤镜、编码和文件拼接完成，无计费请求；不估算本机算力或电费。

| 版本 | 事前范围                                     | 报价 / 上限 / 实际（元） | 结果                                                                               |
| ---- | -------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------- |
| v1   | A、B、C 各渲染 1 秒，拼接 3 秒               | 0 / 0 / 0                | 金、青、绿三个镜头                                                                 |
| v2   | 仅 B 的青色改洋红；锁 A/C，整片 3 秒重新封装 | 0 / 0 / 0                | 对 A/C 的重绘尝试均在调用 FFmpeg 前被拒；只新增 B-v2，`-c copy` 拼接，无整片重编码 |

| 对象             | 本次文件 SHA-256                                                   |
| ---------------- | ------------------------------------------------------------------ |
| A-v1（两版复用） | `5963ee947ddec956042fd1fd6df245932a031128d0be88aff145feff7d6c27c3` |
| B-v1             | `f8d910bceade8a5bdd070f32007743a5c4839be315144ea9e0ea40af82b21aac` |
| B-v2             | `3f6180f16047d88e70111040ac1f615a278637fd8d85aa9c955351f6db498e56` |
| C-v1（两版复用） | `1ac8062f468e70f1bc860af91abc34ce639b60c747035cad861ba1f765bff1fb` |
| v1.mp4           | `eb42a63dfc8ede0c0b654be29978baf102133acbf07e8ae7942f4a8f4df302cc` |
| v2.mp4           | `b2817d0c837e1422ba336c079f1f86df68a3897c668851f3e39a1bce5c4cdd53` |

实测脚本通过：ffprobe 检出两版均为单路 H.264，160×90、12 fps、3 秒；全量解码各 36 帧，按 0、1、2 秒切段逐字节比对各版对应镜头，A/C 不变、B 不同，旧版文件仍符合原摘要。编码器版本不同可能改变文件摘要，复验应检查同轮对应关系。锁是脚本的写入范围约束与摘要核验，不是并发文件锁。未验证变长、转场、音轨、字幕或生成式重绘。

**接入边界：** M5-01 将渲染范围和导出范围分开列明，先核对许可、审片人、接收方和费用；范围扩大先停。若改用 ArcReel，须在独立授权实例重新验证查镜、锁定、调用前报价与实际账单；无人值守只允许核定的读取和询价，付费须逐次授权并由人或独立限额网关提交。订单状态未知先查单，无法查询则冻结额度并交人工核对。

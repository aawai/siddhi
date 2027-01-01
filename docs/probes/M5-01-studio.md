# 分镜工作室：单镜与两类局部修订 · M5-01

[探针和选择依据](M5-P-creation.md) · [软件候选的回归和试用](../acceptance/m4-trial/README.md)。本文保留领取时的实施契约；[实测、修订、失败留档与放行边界](../acceptance/m5/README.md) 另记。S14 漫画和 S15 小说分别使用原创材料、分开验收，复用同一套非模型行动。没有远端 ArcReel 或生成式绘制能力。

```json
{
    "id": "M5-01",
    "status": "Todo",
    "depends_on": ["M4-05", "M5-P"],
    "prerequisite_evidence": [
        "../acceptance/m4-trial/README.md",
        "M5-P-creation.md"
    ],
    "integrator": "Siddhi-Lead",
    "implementer": [
        "Siddhi-Lead",
        "StudioNode",
        "StudioRender",
        "StudioUI",
        "StudioPreview"
    ],
    "acceptor": ["StudioBoundaryReview", "StudioExperienceReview"],
    "scope": [
        "shared/studio.ts",
        "src/studio/",
        "web/src/studio/",
        "scripts/studio/",
        "tests/lab/",
        "tests/integration/",
        "tests/unit/",
        "tests/e2e/",
        "src/execution/",
        "scripts/private-node/",
        "web/src/execution/",
        "web/src/delivery/"
    ],
    "contract": "shared/studio.ts",
    "inputs": ["comic/C01 单镜", "C03 表情", "N02 配音台词"],
    "deliverables": [
        "只读核价、素材及声明校验",
        "逐镜审批、私有节点剪辑、候选预览和导出"
    ],
    "expected": [
        "新旧镜号和内容可追溯",
        "范围扩大、过期或缺少独立审片均停止",
        "可按时间线定位并复验单镜"
    ],
    "checks": [
        "pnpm check",
        "pnpm build",
        "pnpm test:unit",
        "pnpm test:integration",
        "pnpm test:e2e",
        "pnpm test:pg"
    ],
    "acceptance": ["S10", "S14", "S15"],
    "forbidden": ["引入行业专有事项状态", "外发原件", "付费", "代签或发布"]
}
```

## 从材料到签署

- 管理员登记保留能力 `studio.ffmpeg@1`，绑定同项目私有节点。执行人、独立验证人、接收人三者分开，在有效标准约定中指定。只有事项负责人能核价和批准。原有正文限行仍有效时，不得借此替换材料。
- 负责人校准来源定位、素材许可和使用范围。原始页为 PNG，小说为 UTF-8 纯文本；下游最多 12 镜、总长 ≤ 60 秒，逐镜 1～15 秒（步长 40 毫秒）。底图和透明层使用 960 × 540 PNG，画面自下而上叠加。平移为像素，默认起点、终点均为原位（0,0），摆动为横纵振幅及周期数，显示和渐入渐出为镜头总时长百分比。表情只绑定一个非底图层，编号从 0 开始。台词可用已确认的单声道 PCM WAV 配音，音轨不得截断。无配音即静音加字幕；不生成音乐。
- `POST /items/:id/execution/studio/quote` 接收 `studioRequest`，只读返回零费用报价、待确认镜次和本次完整行动。核价不会创建订单或开始制作。每镜分别确认制作或复用，另确认整片导出；沿用同一操作号提交 `/execution/actions`。绑定节点、素材摘要、脚本、约定、身份、本次操作和修改范围，改变任何一项要重新核价。上限为零，禁用模型与外部工具计费，不允许自动重试；原动作结果不明只按原键核实，仍不明则停止。其他有账单的动作沿用原查单与冻结规则。
- 私有节点按指定行动领取、分片传输、写回进度与输出，不设候选状态。提交可编辑的 `script.json`、带起止点的 `dialogue.srt`、逐镜 `镜号-v镜版.webm` 和 `movie.webm`（VP9 / Opus，25 fps）。时间线、对白、输入引用、媒体 ID 和 SHA-256 同时固定在候选正文 `studio.cut/1`。只将本次新文件作为运行输出，历史镜头按已认可的引用绑定；采纳前核对上传来源、集合、名称、类型、摘要、时间线及脚本和字幕全文摘要。版本身份不可仅从用户粘贴的 JSON 推断。
- 执行人采纳，审片人实际复播、对照原件，记录技术和内容结论；接收人针对这一版签署。上述验证不会替人确认画面、效果或忠实度，不提供自动发布。历史行动、普通文本、文件及人工交付不改格式，无数据库迁移。停用节点和能力可停止新领取，旧稿仍按原权限读取。

## 必须能拒绝的修改

以本事项最近认可、同约定且经查验真实采纳来源的一版为基准。表情只能替换目标层图片和表情说明；一句对白只能改变指定台词、重新录制的配音、该镜时长。相同摘要换名不算重新交付。未改镜头保留原镜号、镜版、文件 ID 和摘要，只按时长重新计算衔接与字幕起点。若重新制作全部镜头，必须另选全量、写明理由并确认；不可复用局部授权。旧版不被覆盖。

[业务反例](../../tests/unit/studio.test.ts)先于服务实现提交。计划在真实隔离服务上先做一镜，再分别比较第 3 格表情及第 2 镜发声变化。没有实际交付、费用依据、两次审片与独立复核，不核销对应场景。

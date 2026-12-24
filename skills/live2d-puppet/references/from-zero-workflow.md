# 从零创建与复核

## 输入边界

理想输入是一张原始角色图和由它直接生成的 See-Through 分层 PSD。原图用于检查分层重组是否改变角色，PSD 是 PuppetLoom 的必要运行素材。只有 PSD 也可继续，但要报告没有原图作为重组一致性参考。只有原图时先展示确认，再列出三种选择：推荐用户在 `https://modelscope.cn/studios/ljsabc/See-Through/?st=1WIdxVcPQ8ylM43-0Vr14FQ` 以 1024 自行上传、下载 PSD；用户选择偷懒选项后由 Agent 代传当前已确认图片；在线入口不可用时才推荐本地部署。完全没有角色图时，把当前身份、角色设计和项目画风参考直接交给图像模型，取得完成度正常且关键部件可辨的日系二次元原画，实际打开检查并展示给用户，等待确认后再列出这三种路线。不把普通 PNG 改后缀或自行猜层当成分层结果，也不用抽象图或几何测试卡代替正式二次元角色输入。

合适的角色原图为日系二次元单人半身或全身，头部基本端正，脸部基本对称，双眼自然睁开，闭口中立，关键部位没有严重遮挡。人物可以有轻微动态，不限定头身比，也不能为了分层擅自做矮或做成 Q 版。PSD 至少应尽量提供脸、双眼、虹膜/睫毛、眉毛、前发、后发、脖子和上身。缺层时软件会降级，不要把“还能运行”说成“完整语义绑定”。复杂伴生角色只用于压力测试或独立素材，不与正式人物分层结果混为一体。

自动拆层不会替代验收。下载后先验证确实是 PSD，再运行 `inspect`，查看图层预览，并强制从 PSD 实际可见图层重新合成，不能信任内置预览图。把同画布归一化原图、重组图、白底/深色底和差异图一起查看。单独检查从后到前的图层顺序：后裙应在裸露腿后，腿在前裙后，后发在脖子和脸后，眉毛在脸前；实际设计不同则以原画为准。若只是完整独立图层顺序错误，记录为 `accepted-with-repairs`，创建后用 `move-layer` 形成可恢复 revision；若前后结构已粘在同一层，或核心五官/身体区域缺失、第二主体串层、严重错位、有效 Alpha 大面积污染、PSD 无法读取，则拒绝并停止，不转为孤立部件生图、绿幕抠图或代码拼接。呆毛、小配饰、少量边缘残留、孤立噪点和轻微颜色变化等不改变主要轮廓与遮挡的问题也可后修。结构检查和数值差异不能替代视觉结论。

用户只要求生成 PSD、测试 See-Through 或检查分层质量时，在保存原图副本、实际上传副本、PSD、预览、`inspect`、重组对照和 `accepted/accepted-with-repairs/rejected` 三档记录后停止。Agent 填写 `visual-review.json` 后必须通过 `acquire_layered_psd.ps1 -FinalizeReview` 校验并同步 `result.json`，不得手工维护两份互相独立的结论。不得创建项目、编写绑定规格或调用 `agent plan/apply`。只有用户明确要求继续制作角色且分层视觉验收成立，才把原图传给 `create --reference` 并进入后续 CLI 顺序。

涉及拆件、更新 PSD 或补画时，按 `source-art-and-layering.md` 从目标动作核对固定点、可动片和遮挡延展。已有多版 source 任务按实际 review 序号取已复核的候选。创建后用 `describe` 把拆件清单落实到该项目的稳定图层，再填制作规格，缺项按原因处理。


## CLI 顺序

统一通过 `scripts/invoke_puppetloom.ps1` 调用：

开始前先确定本次唯一的规范根目录。任务已经有明确的 PuppetLoom 项目或代码仓库时，输入副本、PSD 修复运行目录、生成素材、规格、迁移候选、测试产物、报告、截图、录屏和最终文件全部写在该根目录内的 `artwork/work/requests/reports/archive` 等职责目录中，不在下载目录、仓库旁边或临时盘另建任务根目录。机器依赖、包缓存和桌面应用用户数据不属于项目产物，可以留在统一工具目录。尚无项目时先在用户指定的仓库或父目录中确定将成为规范项目的目录，再以它作为后续输出边界；下面的盘符只是占位示例。

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 inspect --input E:\Input\character.psd --json
& <skill>\scripts\invoke_puppetloom.ps1 create --input E:\Input\character.psd --reference E:\Input\character.png --output E:\Puppets\Character --seed 42 --json
& <skill>\scripts\invoke_puppetloom.ps1 verify --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 describe --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 render --project E:\Puppets\Character --output E:\Puppets\Character\reports\agent-baseline --suite calibration --revision 0 --size 1080 --focus whole --json
& <skill>\scripts\invoke_puppetloom.ps1 performance --project E:\Puppets\Character --output E:\Puppets\Character\reports\performance-r0 --revision 0 --json
& <skill>\scripts\invoke_puppetloom.ps1 record --project E:\Puppets\Character --output E:\Puppets\Character\reports\agent-motion-r0 --mode autonomous --revision 0 --json
& <skill>\scripts\invoke_puppetloom.ps1 record --project E:\Puppets\Character --output E:\Puppets\Character\reports\agent-secondary-r0 --mode secondary --revision 0 --json
```

### 创建前需要修 PSD 时

运行前先确认 Photoshop 没有在使用。包装脚本检测到任何已运行的 Photoshop 进程时，必须在连接 COM、改变窗口状态或打开文档之前拒绝执行；不得为了自动化隐藏、退出或复用用户当前会话。自动化结束时只有其会话不存在剩余文档才允许退出 Photoshop，否则保留窗口可见并报告异常。

普通创建只会在导入时忽略透明度很低、范围极小且与主体断开的高置信度 Alpha 噪点，不会生成一份已经清理好的 PSD。用户需要交付修复后的 PSD、残片超过这条保守清理边界，或已确认某个图层/区域需要改动时，使用包装脚本的 `psd` 命令族。先查看原图、未增强白底/深色底合成、单层预览和 Alpha 定位证据；存在多份候选时先建立逐部件来源清单，选定基础 PSD 和规范画布，再把已经证实的修改写进 JSON 配方。整层都是独立背景残片或托底时才用 `delete-layer`；只有矩形范围完全属于杂质，且不碰主体轮廓、阴影、抗锯齿和隐藏的运动延展时才用 `clear-region`；白边和边缘污染分别只在证据成立时使用 `remove-white-matte` 与 `defringe`。若要保留语义层、只替换其中已经客观清理的杂质，把保持完整画布和原始位置的透明清洁层列入 `sources`，再用 `duplicate-layer`、`delete-layer` 和 `rename-layer` 替换原层；不能裁成局部素材后凭目测重新摆放。检测到矩形边界本身不等于可以删，不能把角色本来需要的补底、被遮挡结构或有效颜色块当作硬矩形托底。

配方必须使用 `version: 1`、`kind: "puppetloom-photoshop-psd-repair"`、`basePsd`、至少一项 `operations`，并在 `checks.requiredLayers` 中列出修复后必须保留的核心层；有原图时同时填写 `referenceImage`。`sources[].canvasPolicy` 与 `extract-white-region.canvasPolicy` 默认是 `require-match`；只有同一整画布构图、宽高比一致但分辨率不同的 donor 才显式改成 `fit-full-canvas`。预演会把基础 PSD、每份 donor、每个原画补件输入的尺寸、哈希和实际缩放记录进 `input-manifest.json`，尺寸不匹配或宽高比不同会在启动 Photoshop 前拒绝。所有图层选择器、`splitX` 和 `[left, top, right, bottom]` 都使用规范画布坐标并来自本次检查，不能照抄旧角色或示例坐标。正式修复先做只读预演，再执行到待视觉复核状态：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 psd repair --recipe E:\Puppets\work\maid-repair\recipe.json --output E:\Puppets\work\maid-repair\maid-repaired.psd --workdir E:\Puppets\work\maid-repair\run --dry-run --json
& <skill>\scripts\invoke_puppetloom.ps1 psd repair --recipe E:\Puppets\work\maid-repair\recipe.json --output E:\Puppets\work\maid-repair\maid-repaired.psd --workdir E:\Puppets\work\maid-repair\run --json
```

首次启动任务时，`--output` 必须是新的 PSD 路径，`--workdir` 必须是新的操作目录，原 PSD 永不覆盖。任务中断或 Photoshop 失败时保留该目录，不删除半成品；输入没有变化时用原命令、原输出和同一个 workdir 重跑，命令会校验输入哈希、归档局部输出并恢复同一任务。第二条命令正常完成 Photoshop 和自动检查后会返回退出码 4、`status: awaiting-visual-review`；这是要求外部 Agent 看图的预期暂停，不是修复失败。实际打开返回的 `recomposition.png`、`on-white.png`、`on-dark.png`、`on-checker.png`、`layer-contact-sheet.png`、`layer-detail-sheet.png`、`layer-alpha-sheet.png` 和有原图时的 `reference-comparison.png`。缩略总览用于扫查全部图层，细节图用于确认每个部件的完整轮廓与画布截断，Alpha 图用于确认浅色实体内部不透明；不能把颜色亮度直接当作 Alpha，也不能只看整图后填写结论。逐项填写操作目录自动生成且已绑定证据哈希的 `visual-review.json`，然后定稿：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 psd finalize --workdir E:\Puppets\work\maid-repair\run --decision E:\Puppets\work\maid-repair\run\visual-review.json --json
```

若 Photoshop 已经产出新的 PSD，需要重新打开现有结果、补齐或再生证据，使用下面的替代入口；`psd review` 不是每次 `psd repair` 后还要机械重复的一步，它和 repair 都会进入同一个视觉定稿关口：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 psd review --input E:\Puppets\work\maid-repair\maid-repaired.psd --recipe E:\Puppets\work\maid-repair\recipe.json --workdir E:\Puppets\work\maid-repair\review --json
& <skill>\scripts\invoke_puppetloom.ps1 psd finalize --workdir E:\Puppets\work\maid-repair\review --decision E:\Puppets\work\maid-repair\review\visual-review.json --json
```

自动结构或 Alpha 检查失败时停止，不能靠视觉结论强行接受。`accepted` 才能直接把新 PSD 交给 `create`；`accepted-with-repairs` 必须保留非阻断修复计划，并继续遵守用户明确接受后才能进入创建、未修完不能报告成品的上层规则；`rejected` 停止。最终结论绑定输出 PSD 和全部证据哈希，证据或 PSD 改变后必须重新运行 repair 或 review，不能改写已经定稿的终态。

先查看 `inspect` 返回的 `preflight`：普通创建保持自动 Alpha 清理，不传高级例外参数。系统默认只移除透明度很低、范围极小且与主体断开的高置信度噪点，眼睛高光、细发丝和装饰等疑似有效细节继续保留，源 PSD 始终不改。`--preserve-alpha-noise` 只用于诊断时保留全部区域；只有用户明确接受可能误删绘画细节时才使用 `--clean-alpha` 激进清理。不要把这两个高级例外变成普通用户创建角色前必须勾选或决定的步骤。

`create` 输出必须是规范根目录内的新目录或空目录；每次 `record` 也使用该项目内部新的证据目录，软件不会覆盖同名证据。上面的 `record` 只在确实需要连续视频且用户允许时运行，不是固定交付物。参考图缺失时省略参数，不得代入不对应的图片。成功生成 `semantic/grouped/minimal` 任一等级都返回 0；2 是输入或补丁无效，3 是文件系统、项目或运行时错误。创建完成后始终维护一个规范项目目录，以内部 revision、session 和证据历史管理版本，不复制 `Character-r1/Character-r2` 一类目录。

`visual-review.json` 已记录独立图层顺序修复时，先用 `author inspect` 取得稳定 layer ID，再用 `author apply` 提交 `move-layer` 操作。`beforeLayerId` 表示把目标放到参照层后面，`afterLayerId` 表示放到参照层前面；二者只能提供一个。用户要求调整“整个图层顺序”时，必须从后到前检查当前角色每一组可见重叠和遮挡关系，不能只核对新增、替换或用户最后指出的图层；收到更新 PSD 后即使只有少数纹理变化，也要重新完成这次全局遮挡闭环。每次移动后重新 `render` 中立、眨眼和相关动作极值，确认腿与前后裙、后发与脸颈、外衣与脖子、项链主体与吊坠、脸与眉眼等实际设计关系成立，并查看连续运动中是否穿插或露出断面。示例关系只提醒常见风险，最终顺序仍以该角色原画和 PSD 重组为准。不要直接改 `puppetloom.json`，也不要静默改写源 PSD。

```json
{
  "version": 1,
  "baseRevision": 0,
  "label": "修正独立图层遮挡顺序",
  "operations": [
    { "op": "move-layer", "layerId": "back-skirt", "beforeLayerId": "left-leg" },
    { "op": "move-layer", "layerId": "back-hair", "beforeLayerId": "neck" },
    { "op": "move-layer", "layerId": "left-eyebrow", "afterLayerId": "face" }
  ]
}
```

这里的 ID 只是结构示例，实际补丁必须使用当前项目 `author inspect` 返回的 ID 和 revision；不能照抄示例。

## Agent-first 修改顺序

创建后的基础结果和已有项目都通过外部 Agent 调用 CLI 继续工作。用户要求整模时处理整模，点名一个部位时不扩写成其它部位。选择修改入口时遵守下面的优先级：

1. 外部 Agent 先看基线，用 `agent specification` 取得结构化模板并填写明确意图，再使用 `agent plan/apply --spec` 完成整模或分部闭环。软件负责确定性制作、自检、安全收敛、提交和证据；理解用户、视觉判断和下一轮返修由外部 Agent 负责。
2. 顶层 Agent 无法表达、但参数、关键形、变形器或物理能够表达的目标，使用 `author inspect/apply` 高层修改。
3. 只有局部顶点、轴心或权重需要修正时，才使用 `describe --layer` 和稀疏 `calibrate`。
4. `edit` 是用户明确想手调或公开 CLI 无法表达局部修正时的备用入口。桌面应用不运行 Agent 编排，不把用户变成人工网格制作员，也不继续补手工工具来绕开 Agent 任务。

已有项目执行“完成整模”“检查遗漏”“继续做完”前先审查，后写入。运行 `history/verify/describe`，读取当前 revision、所有实际存在的部位、accepted/rejected/unreviewed session，并用准确 revision 的高分辨率整模和局部证据检查已接受结果。整模审查覆盖所有实际存在部位，但 `apply` 只覆盖确有可见缺陷且本轮获准修改的部位；不要为了覆盖部位清单而重做已经成立的结果。若没有待修缺陷，不执行 `apply`、`author apply` 或 `calibrate`，不创建新 revision。

用户问“这轮最新版”“全部做完了吗”或要求查看这轮解决的问题时，先从完整任务、批注和后续纠正重建需求清单。逐项读取公开入口的实际默认值或本次调用参数、规范项目当前 revision 的真实数据、匹配证据和接受记录；不能从代码存在、帮助文本、测试夹具或隔离副本反推正式用户路径已经启用。`test/artifacts`、临时迁移目录和报告副本不能参与“哪个是最新版”的判断。后来的单项截图只修正该项，不自动取消此前仍在同一任务内的其它要求。

整模的正式入口是先取得与当前 revision 绑定的模板，由外部 Agent 看图后编辑成 `rig-spec-rN.json`，再计划和执行：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 agent specification --project E:\Puppets\Character --scope whole --json
& <skill>\scripts\invoke_puppetloom.ps1 agent plan --project E:\Puppets\Character --spec E:\Puppets\rig-spec-r0.json --json
& <skill>\scripts\invoke_puppetloom.ps1 agent apply --project E:\Puppets\Character --spec E:\Puppets\rig-spec-r0.json --json
```

只处理一个部位时，在生成规格模板时把 `--scope` 设为稳定 ID：`headFace`、`eyes`、`mouth`、`frontHair`、`backHair`、`ahoge`、`ears`、`headwear`、`body`、`topCloth`、`skirt`、`tail` 或 `accessory`。例如：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 agent specification --project E:\Puppets\Character --scope frontHair --json
& <skill>\scripts\invoke_puppetloom.ps1 agent plan --project E:\Puppets\Character --spec E:\Puppets\front-hair-spec-r0.json --json
& <skill>\scripts\invoke_puppetloom.ps1 agent apply --project E:\Puppets\Character --spec E:\Puppets\front-hair-spec-r0.json --json
```

模板不能原样执行。外部 Agent 必须根据用户目标和实际基线填写 `goal`、角色专属 `anatomy`、选择 `parts`、调整每个部位的数值 `intent` 并写出基于画面的 `rationale`。先逐层检查模板列出的当前 `layerIds`；结构敏感部位必须按本项目写实：头脸和嘴保留实际斜轴，前后发写实际发束与根部，左右耳、头饰和上衣写实际轴心及覆盖全部网格顶点的固定/释放权重，头饰显式选择 `crown` 或 `null`。不能复制旧角色的发束数量、耳根、镜像方向、头饰长宽比规则或对称脸点。`plan` 只读，先核对 `inputMode: structured-specification`、`baseRevision`、`requestedParts`、草稿、目标 layer、anatomy 覆盖、各部位 `checks/repairs/assetRequests`、`canApply` 和 `blockers`。存在不兼容草稿、结构覆盖不全、自检失败或 revision 冲突时停止，不清空用户的其它工作。`apply` 只接受 `--spec`，按确定顺序处理存在的部位，每个成功部位形成独立可回滚 revision、session、前后证据和 Agent 报告；最后返回整模 `verification` 和汇总报告。`not-present` 表示项目没有相应图层，`needs-assets` 表示现有结构无法实现目标、确实需要补充素材，`blocked` 才是本轮无法继续的问题。不得伪造缺失图层，也成功执行的部位是 `awaiting-visual-review`，不得把命令成功或上述三种状态说成视觉制作完成。

整模 `apply` 不是整体事务。它逐部位提交，前面已完成的 revision 不会因为后续部位 `blocked` 自动回滚；返回后逐项核对 `status`、实际 from/to revision、session、报告路径和 `history`。当前只有前发 Agent 能在提案等价时明确返回无变化，其它主运动和次级部位可能仍提交 revision，所以成熟项目不能用整模 `apply` 代替只读审查。`coherenceChecks` 只覆盖软件当前声明的跨部位规则，不能替代对全部历史 accepted 结果的视觉保护清单。若整模最终阻断且已落盘的候选没有被接受，标记所有受影响 session 为 `rejected`，恢复最后接受的 revision 并复核。

`agent front-hair plan/apply`、`agent secondary plan/apply` 以及顶层 `--instruction/--scope` 是保留的精细或旧调用兼容入口；正式外部 Agent 流程使用结构化规格，不能把理解自然语言的责任推回软件。桌面应用只用于播放、查看和必要的人工兜底，不应出现项目内嵌的 Agent 对话入口。

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 agent front-hair plan --project E:\Puppets\Character --instruction "检查并重做前发运动" --json
& <skill>\scripts\invoke_puppetloom.ps1 agent front-hair apply --project E:\Puppets\Character --instruction "检查并重做前发运动" --json
& <skill>\scripts\invoke_puppetloom.ps1 agent secondary plan --project E:\Puppets\Character --part tail --instruction "尾巴根部固定，回弹自然" --json
```

其它当前可由高层结构表达的修改使用：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 author inspect --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 author apply --project E:\Puppets\Character --patch E:\Input\authoring.json --json
```

补丁只包含用户点名部位所需的参数、关键形、变形器或物理操作，并使用刚读取的 base revision。已有项目若被用户明确指定为只读对照，不在其中执行 `apply`、`author apply` 或 `calibrate`；只对另行获准的工作项目写入，并在交付前核对对照项目没有变化。用户在任务中追加的范围和素材限制立即生效：说“只使用现有素材”时不得运行 `enhance`、生成或下载新图、修改 PSD 或把参考图加入项目；允许继续制作现有素材能支持的部位，缺口只报告为 `needs-assets`。说“不要视频”时不得运行 `record`，不能把证据偏好擅自改写成素材或能力扩展。

用户要求建立或补齐标准表情、肢体、耳朵、尾巴等可触发动作时，先按真实图层只读规划，再写入同一项目的可恢复 revision：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 actions plan --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 actions apply --project E:\Puppets\Character --json
```

逐项核对 `completed/not-present/needs-assets/skipped`、`preserved` 和实际动作。默认 `daily` 保留原肢体动作。明确需要肢体试姿才用 `--profile extended`，已有专用绑定或多层手掌时跳过整肢模板。角色专用头身和肩眉控制见 `body-tracking.md`。计划和写入使用相同选项。重复计划应无待写入变化，若仍提出相同修改先查 revision 和幂等性。

## 视觉复核

已有合成图或短动作出现异常时，按 `motion-and-coverage.md` 选择对应的已保存版本、图层和动作段。先复用已有对照，只有需要区分模型响应、局部物理输出或 UV 遗漏时才调用诊断工具。当前项目结构、资产与历史状态不明时可先用 `doctor --project <目录> --json`，它针对当前项目，不能替代旧版本对照或实际播放。

始终查看准确 revision 的 `pose-sheet.png`、`motion-sheet.png`、每个 `focusComparisonSheet` 和 4×4 `focusMotionSheet`；只有需要定位单帧时才读取 `focusMotionManifest`，不能只读取路径或 JSON。需要新的高清证据时运行 `render --project <directory> --output <new-directory> --revision <n> --size 1080 --focus <part>`，并用 `play --project <directory> --revision <n>` 打开同一候选。打开新 revision 前关闭或明确替换旧角色窗口，不能让用户在多个过期窗口中猜哪个是当前结果。主姿态逐格检查中立、左右转、向上看、向下看和四个组合方向；动态进入、保持、退出确实影响判断且用户允许视频时，再运行 `record --project <directory> --output <new-directory> --mode autonomous --revision <n>`。secondary 证据必须证明主运动归零；若使用报告，其 `headAndBodyFrozen: true`，且头、身体、视线、呼吸、眨眼和嘴部极值都应为 0，再检查前后发、呆毛、耳朵、衣摆与尾巴的独立惯性。报告中的绝对项目路径、`baseProjectSha256`、`revision`、`currentRevisionAtStart` 和窗口比例必须匹配本次任务，不能拿旧进程、旧视频或文件名推测代替。放大查看脸缘、眼角、前发发梢、头皮/发饰边界和脖子连接，不能只看整张缩略图。

`verify.valid`、17 个安全姿态和 Agent checks 只证明对应结构与安全条件。修改后必须使用 from/to revision 的前后证据，并在准确 to revision 上检查允许的连续证据。目标部位应以源图像像素计产生可见连续变化，根部没有脱离，进入、保持、回正和回弹没有跳变，未点名区域及历史 accepted 结果没有明显退化。归一化数值改变或不到一个源像素的位移不能冒充“肉眼可见”。若参数存在但目标部位不动，或全绿检查下实际观感更差，本次结果仍失败。定位首次出错的环节，按已授权目标继续局部返修。需撤回时只恢复受影响的变化，保留其他已接受结果，不修改阈值掩盖问题。

视觉异常先用摘要 `describe` 找稳定 ID，再运行 `describe --layer <id> --revision <n>`。顶点补丁使用输出中的完整 `delta`，不是在当前画面上重复累加；权重使用该顶点的当前绝对值。`alphaTopology.componentCount/components` 用于识别一个纹理中合并的头饰、双耳或其它分离部件，再决定是否需要多个锚点、局部权重或重新分层。坐标原点在画面左上，X 向右、Y 向下；`side` 是角色自身的解剖学左右，角色 left 通常位于画面右侧。不要直接改 `puppetloom.json`。

缺少闭眼或张口时，先检查 PSD、项目现有图层和 `requests/asset-requests.json`，盘点中立状态已经具备什么。已有闭嘴图层直接作为 `mouthOpen=0`，不能再生成一张闭嘴图替换它；默认只处理真正缺少的一个张口；左右闭眼先检查独立眼白与睫毛是否支持几何闭合，不能仅因没有 eyeClosed 图层就发起补图。微张嘴或音素嘴形只有用户明确需要对应表情或独立触发时才补，不参与默认麦克风口型选择。生成闭眼前先检查睁眼、虹膜和睫毛是否是独立图层，还是已经烘焙进脸部；烘焙眼不能靠线状覆盖物真正闭合，必须生成带正确肤色和睫毛的完整眼睑遮挡补片，或先修复 PSD，并在准确 revision 的合成中确认原眼完全消失。完整角色制作中，真正缺少的默认表情由 Agent 生成和检查，不再向用户逐项索取授权。生成时同时参考原画、PSD 重组图和请求裁图，严格继承线稿、睫毛体量、眼角、口腔配色、阴影和抗锯齿；闭眼不能是一条弧线。PNG 的尺寸、Alpha、位置、左右和覆盖率符合请求后才运行 `enhance --assets <directory>`；命令返回的 `accepted` 才算接入，`rejected` 不能当成成功。用户明确限定现有素材或禁止生图时保留请求但不执行增强，并报告 `needs-assets`。

## 现有项目接入新增能力

软件升级、CLI 新增能力或项目格式增加字段不等于源 PSD 变化。规范项目仍使用原来保存的同一 PSD，而只是缺少后来增加的多房束、侧脸深度或可选躯干体积数据时，先运行：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 extensions plan --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 extensions apply --project E:\Puppets\Character --json
```

只有用户目标和素材确实需要躯干体积时才添加 `--torso-volume`，不能把它当成所有角色的默认身体效果。`plan` 必须读取项目自己的源 PSD，并把新增数据作为同一规范目录中的可恢复 revision；执行后重新检查需求清单，不能只凭 `extensions` 命令成功就宣称所有点名能力都已进入项目。

## 更新 PSD

收到同一角色的新 PSD 时，不在规范项目旁边创建另一个最新版，也不直接覆盖仍在使用的项目文件。先在规范项目内部建立新的迁移工作目录和候选目录，运行：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 migrate --project E:\Puppets\Character --input E:\Puppets\Character\work\psd-refresh-v2\input\character-v2.psd --reference E:\Puppets\Character\work\psd-refresh-v2\input\character-v2.png --output E:\Puppets\Character\work\psd-refresh-v2\candidate --json
```

查看候选的 `reports/migration.json` 和 `migration-patch.json`。`exact` 才允许迁移几何校准和兼容的项目专属补充；`geometry-changed`、`missing` 或 `ambiguous` 必须按新 PSD 重新描述、制作、渲染和校准，不能复制旧权重后缩小幅度掩盖。随后在候选上完成全局图层顺序、全部点名部位、表情、动作极值和连续运动复核。候选通过后，把原规范项目的旧运行状态移动到项目内部带时间或 revision 的 `archive` 目录，再把候选晋升到原规范项目路径；这是一次可恢复的项目内晋升，不删除旧状态，也不留下 `Character-v2` 与原目录竞争“最新版”。晋升后重新运行 `history/verify/describe/render`，并核对项目保存的源 PSD 哈希就是用户本轮提供的文件。

## 结果反馈与人工备用

用户对自动结果的反馈优先由外部 Agent 解释为同一范围的新规格，例如“摆动幅度小一点”“滞后太慢”“呆毛太弹”。Agent 重新查看当前 revision，生成新模板并调整对应 `intent/rationale`；高层 authoring 能承接时才修改对应关键形或物理。不要先要求用户指出顶点、权重或参数编号。

只有自动或高层入口不能表达的局部校正才用 JSON 稀疏补丁和 `calibrate`，每次修改后用 `compare`。用户明确希望自己调时运行：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 edit --project E:\Puppets\Character
```

候选结果先运行定向安全检查并展示准确 revision 的高清画面或角色窗口，不在用户看候选前先耗时跑完整回归或执行推送。用户接受后运行 `evidence --project <directory> --session <id> --status accepted`，再完成获准范围内的完整回归和发布操作。用户拒绝自动制作或人工校正时，运行 `history` 找出本次所有 session，分别用 `evidence --project <directory> --session <id> --status rejected` 标为 `rejected`，再 `restore --revision <最后接受的 revision> --base-revision <当前 revision>`，撤回应只涉及被拒绝的变化，并检查准确 revision 的恢复证据；用户已授权继续修复或提出新方向时按具体缺陷继续返修。恢复会保留新审计记录。

运行角色用 `play --project <directory> --revision <n>`，明确检查的 revision，避免当前校准变化后仍观察旧窗口。不要为了演示而自动接入可选闭眼/嘴形；缺少它们时，眨眼和嘴部保持安全状态即可。完整项目交付前用新的项目内证据目录运行 `performance --project <directory> --output <new-directory> --revision <n> --json`。它会锁定准确 revision，在真实角色窗口分别测量活动态和暂停态，返回每轮 FPS、p95、p99、最差帧、40ms 以上长帧、直接渲染耗时和 `diagnosis.frameDropSource`；只有 `valid: true` 才通过，`ok: true` 只表示命令成功完成。固定 23 层 fixture、只看平均 FPS 或未注明 revision 的旧报告都不能替代本项目证据。任务仅涉及软件维护、Skill 或只读试算时不启动桌面。若要交付完整角色窗口或编辑器，先确认当前允许的验证方式，在授权范围内通过桌面端 `edit` 或 `play` 实际读取晋升后的规范绝对路径，并检查“最近项目”出现的是同一路径而不是迁移候选、旧副本或仓库外目录；CLI 创建成功但桌面端没有读取规范项目，不算完成项目交付。

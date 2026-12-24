# 动捕与换动作

把角色只做一次的绑定、每次采集的站姿校准、某段表演专有的动作轨道分开检查。能播出精修动作，只能证明那段动作能播。判断换动作是否要重调，必须检查新输入下的实际网格与画面。

## 确认能驱动

单张正面图通常先用原有垂手和整手换图。按角色的画面方向确认拇指、掌根和袖口，换图时腕根应连续。只有目标确实包含翻掌、分指，素材也有可信的对应视角时，才进入下文的高可动流程。日常测试优先选听见招呼、看向目标、点头和放松，避免拿深蹲、交叉手或极限屈肘代替用户要的效果。

### 已经有独立动作控制的角色

`--profile extended` 只给单层、没有专用绑定的完整手臂试挥手。只有手掌或同侧有多张替换图时跳过。原地踏步要求两侧同时具有可驱动的完整腿图。角色已有的挥手、换掌和交替抬脚继续使用原动作，扩展试姿不会替换它们。

`actions plan/apply` 默认 `daily`，增加的 `action-listen` 先移视线、侧头、转移重心，再点头回正。它不要求角色按某段参考片补齐时间轴。先检查实际拟用参数的正负方向与幅度。通用头身控制没有用到精修形状时，可给计划和写入传相同的 `--channels <json>`，只影响这条新动作。例子里的值换成本角色已有的参数 ID。

```json
{
  "head-yaw":"faceTurn", "head-pitch":"nod", "head-roll":"tilt",
  "body-sway":"hipShift", "body-roll":"lean", "body-pitch":"bodyDrop",
  "shoulder-left":"leftShoulder", "shoulder-right":"rightShoulder", "brow-lift":"brows"
}
```

只写需要替换或补充的项。映射目标必须是有绑定、无系统语义、未被物理占用的连续参数，各项不能重复。已经指定的头身通道会让同方向的通用待机控制停在中立，防止重复转头。没有对应肩眉控制就省略，不通过旋转整张袖子补出动作。映射结果随普通可编辑轨道保存。已有同名动作时会保留，要修改那条动作用选定的 `upsert-behavior`。

先用 `diagnose action` 找主动输入、被手调接管的输出、视线和身体开始响应的时间，再对照正常速度回放。没有视线变化的单项形变测试仍可检查衣料，不能据此评价完整表演。输入混合时区分未提供、明确归零和权重为零。排查局部跟踪时只给一个关节数据，确认另一边和时间轴动作仍能生效。

用 `history` 和 `author inspect --project <目录> --json` 确认当前 revision、`captureRig` 和已有语义参数。检查 `runtime.features.upperBodyTracking` 是否关闭。旧工程可能只有开启的功能开关、一个抬臂信号和另一套手调肩肘参数。先停用自动演出，单独试一侧，再检查另一侧和中立姿势。若通道在变而顶点没动，先查输入、绑定目标和控制优先级。

## 一次性绑定

从角色中立画布取得真实关节位置。注意角色左侧在正面图的画面右边。按图层内容确认袖子、前后花边、鞋和裙摆的归属。用 `author apply --project <目录> --patch <补丁> --json` 提交 `set-capture-rig`，用当前 baseRevision，操作里的 `rig` 是完整配置。只需在内存试装时用 `applyAuthoringOperations`。以下片段只说明一条手臂的字段。图层 ID、关节点、角度、行程和参数应来自当前角色。

```json
{
  "op": "set-capture-rig",
  "rig": {
    "chains": [{
      "kind": "arm", "side": "Left",
      "root": {"x": 0.62, "y": 0.31},
      "hinge": {"x": 0.68, "y": 0.45},
      "end": {"x": 0.72, "y": 0.58},
      "layers": ["arm-l"], "tips": ["hand-l"],
      "covers": ["cape-l", "rear-lace-l", "front-lace-l"],
      "limits": [110, 90, 32], "sleeve": 0.8, "frontOrder": 9
    }],
    "travel": {"x": 0.08, "y": 0.1},
    "hems": [{"layer": "train", "waist": {"x": 0.5, "y": 0.48}, "floor": 0.96, "spread": 0.2}],
    "responses": [{"input": "pelvisX", "parameter": "skirtSwing", "follow": 0.15, "drag": 0.7, "frequency": 2, "damping": 0.75}]
  }
}
```

- 每侧手臂填肩、肘、腕，腿填髋、膝、踝。位置按整幅画布宽高归一化，角度上限用度。整条连续绘制的肢体放在 `layers`，独立手掌和鞋放在 `tips`。同一层只能有一个归属。没有独立手掌时留空，开合只能使用角色已有的指形变形或换图。
- `covers` 绑定同一肩部的披肩和花边。原始后花边在上臂后面，前花边和披肩在前面。`frontOrder` 指定肢体运动时的基础顺序。检查横过腰部的姿势。连续手臂分上臂、袖口内的肘段和前臂三段绘制。肘段要在腰带前、花边后，前臂可以越过披肩。对自然下垂且带披肩的手臂，肩部向内转到开口边界后，剩余旋转交给肘部。若手到不了胸前，先核对中立肩肘轴和袖口位置。裙衬在腿后，短裙在腿前，腿和鞋不能整体盖住短裙。
- `travel` 控制骨盆行程。`hems` 让长裙在下蹲时从腰部到地面逐渐收拢，短裙不需要锁到地面。用 `responses` 连接已有的褶皱、裙摆、发束等局部参数。每项使用一个输入，多个响应可驱动同一参数。`follow` 是随动量，`drag` 使用延迟值与当前值之差，`frequency` 用 Hz，`damping` 是阻尼比。短裙快、长裙慢，发束根据长度与支点分开处理。急停后应自然收住。避免同一部位叠加相同方向的整段动作和动捕驱动。

## 高可动手臂和五指

先看用户需要的动作。翻掌时腕根要留在袖口，肘弯曲时薄纱要盖住皮肤。逐指输入要求各指有独立纹理和指根，整只手的两张正反图只能用于换图。没有画出手背、侧缘、指甲面、被袖口挡住的腕根时，先按原衣料和肤色补画缺面，每次试装看过接缝再继续。

1. 将上臂和前臂的肘端补圆并对准同一个肘心。用肩、肘、腕定位。对大袖分离前臂底色、透明袖、腕花。先单转肘腕看轴心，再做纵深和衣料滞后。花边围住袖根，前臂带腕花和手一起越过衣服。若出现横向肤色亮线，检查皮肤和薄纱进入前景的先后以及网格间距。若整手翻到另一边，先查掌向、指根和左右镜像，再看手腕平面内转角。
2. 每个手臂链的 `layers` 只留原完整手臂，`tips` 留空。使用 `drawings` 时保留 `upper/forearm/relaxed/palm` 和 `mirror`。每个拆件以 `{layer,start:{x,y},end:{x,y}}` 记录纹理 UV。附加纹理保持可见标志开启，静态透明度置零，防止中立时叠出多只手。两侧可共享纹理，镜像时肩肘腕与输入侧别仍分别配置。
3. `drawings.sleeveParts` 包含 `skin/fabric/cuff`，可用 `fabricOpacity` 调整透光度。皮肤和纱从肘心到腕心，腕花从腕心指向手指。肘心以上要有足够覆盖。网格按袖长和横向褶皱细分，别只给四角。
4. `drawings.hand` 配合 `sleeveParts` 使用。`face/edge/back` 分别为掌心、侧掌、手背，共用腕点和指根方向。`width/height` 分别为掌宽、腕至指根长度相对中立前臂长度的比值。五项 `thumb/index/middle/ring/little` 除纹理 UV 外还需要 `socket`、`spread`、`length` 和 `radius`。指根横坐标用掌宽为单位，以中轴为零，纵坐标用掌长为单位，从腕向指根为正。张角用度，指长相对掌长，半径相对掌宽。`dorsal` 可另绑带甲面的背侧纹理。指腹与甲面的网格应一致，推荐从 21 行 9 列的竖直指片起步，指根到指尖在长度的 45% 和 75% 处分节。拇指单独设置对掌方向和根部重叠，侧面检查哪根手指应该在最前。

### 输入约定

以下通道都要加 `Left` 或 `Right`。左右按角色自身区分。腕角控制画面内转动，掌向控制手心或手背朝镜头。

| 通道 | 范围和含义 |
| --- | --- |
| `palmTurn` | −1 手背，0 侧面，1 掌心 |
| `palmSide` | 有深度时与掌向成对输入，−1 小指侧近镜头，1 食指侧近镜头。连续翻转可用余弦和正弦分别驱动两项 |
| `thumbCurl/indexCurl/middleCurl/ringCurl/littleCurl` | 0 伸直，1 弯曲。外部来源若提供伸直度，先确认其定义再取反 |
| `upperDepth/forearmDepth` | 0 平行画面，1 指向景深方向。上臂、前臂分别缩短投影 |

每侧传 MediaPipe 顺序的 21 个手点和相应身体帧。双手交叉要核对腕点匹配，低可信或缺失的手指让其单独回落。缺测时省略字段，显式的 0 代表真实控制值。只有身体关键点时，掌向会参考前臂倾角，手指为放松或展开姿态。此时不可把自动姿势说成采集到的手势。

可在已打开的角色窗口用 `runtime set --viewer <ID> --source hand-check --joint shoulderLeft=0.4 --joint elbowLeft=1 --joint palmTurnLeft=1 --joint indexCurlLeft=0 --joint middleCurlLeft=0 --joint ringCurlLeft=1 --joint littleCurlLeft=1 --joint thumbCurlLeft=1 --ttl 1800` 检查单侧剪刀手。再看两种侧转、各指单独半弯与全弯、指甲遮挡、握拳和丢点恢复。保留旧录制的事件、时序和重置点，单独制作缺失通道的演示，注明输入来源。PuppetLoom 的动捕绘制能力与 Cubism 参数导出分开验证。

可参考 [高可动手臂公开示范](https://www.youtube.com/watch?v=kGPdqdbNnP8)、[hal 的多角度手指拆件](https://note.com/hal0x0/n/naff761d33fb4)、[marunaru 的肘部与袖子](https://note.com/marunaru82/n/n03aea05f41d0) 和 [VTube Studio 手部参数定义](https://github.com/DenchiSoft/VTubeStudio/wiki/Hand-Tracking)。

## 采集和复用

桌面摄像头与离线数据共用 `BodyInputMapper`，从 `@puppetloom/core` 或 `@puppetloom/core/browser` 导入。每位表演者保持正面中立约 18 个有效采样帧。归一化视频坐标传 `aspectRatio: width / height`，像素坐标用 1。传入 MediaPipe 顺序的 `poseLandmarks`、可选手部点及毫秒帧间隔。缺点用空位或低置信度，不能用原点填充。短暂丢点会保持后回落，长时间丢失后重新校准。离线数据没有中立预卷时，可在首帧确实适合作基准的前提下重复首帧，并说明这个限制。

```ts
const mapper = new BodyInputMapper()
const controller = new CalmMotionController(project)
// 在同一条连续采集流中复用这两个实例
// hands 为可选数组，每项含 side ("left" 或 "right") 和 landmarks
const motion = mapper.sample({ poseLandmarks, hands, aspectRatio: width / height }, deltaMs)
const state = controller.sampleForRender(nowMs / 1000, {
  nowMs, primaryMotion: false,
  runtimeControl: {
    version: 1, viewerId: 1, capturedAtMs: nowMs,
    sources: motion ? [{ id: "camera", updatedAtMs: nowMs, priority: 55, blend: 1, motion }] : []
  }
})
```

关节通道为 `shoulder/elbow/wrist/hip/knee/ankle/footLift/footShift` 加 `Left` 或 `Right`，另有 `pelvisX`、`pelvisDrop`、`spineLean`。关节值范围为 −1 到 1，抬脚为 0 到 1。腕和肘按父骨段相对角驱动，脚踝按鞋的朝向驱动。脚部可见时输入足部位移和抬升，双脚分别约束。只有旧的手腕信号时会估计肩肘，不能据此推断精确肘位或下半身。已有的显式参数优先于自动响应。

在已经打开的角色窗口中，按任务需要用 `runtime set --viewer <ID> --source check --joint shoulderLeft=0.45 --joint elbowLeft=0.35 --ttl 1200` 单独试关节。完整动作记录用 `runtime replay --viewer <ID> --input <session.json>`。记录中应能区分外部输入与角色专用参数。只有用户要求演示时才按演示流程打开窗口。

## 自动跟随与挂点

在当前 revision 上用 `author inspect` 查清每个输出究竟由谁写入。显式参数和手调轨道（含常数 0）优先。动作里留着这些轨道，就无法证明对应部位能自动跟随。先用 `applyAuthoringOperations` 试装，或在同一个 `author preview` 补丁里替换旧动作和重复的动捕响应。只移除被动输出，手型选择、挥手、脚步、主动耳姿、表情和说话按表演需要保留。通过同一份补丁用 `author apply` 保存，以新 revision 重放。

`set-part-physics` 一次写入整套配置，修改前合并已有项目内容。下面示例中的参数、图层和图层内 UV 都要换成实际值。输入来自参数时取值减默认值，来自关节时读取 `captureRig` 的实时关节。输入可混用，避免把同一个动作算两次。

```json
{
  "op":"set-part-physics",
  "rig":{
    "layers":["chain"],
    "responses":[{
      "parameter":"chainSwing","part":"headwear","frequency":1.9,"damping":0.6,
      "inputs":[
        {"parameter":"param-head-roll","follow":-0.3,"drag":-0.9},
        {"joint":"pelvisX","follow":0,"drag":-0.5}
      ]
    }],
    "attachments":[{"source":{"layer":"clip","uv":{"x":0.5,"y":0.98}},"target":{"layer":"chain","uv":{"x":0.5,"y":0.02}}}],
    "contacts":[]
  }
}
```

- `layers` 只列由这套响应接管旧自动风动的层。已有主运动和局部关键形继续生效。为每个输出事先准备独立的参数和网格或旋转绑定。不要同时用旧物理组、动捕响应或另一条跟随规则写同一参数。
- `follow` 决定静止时跟随多少，`drag` 乘以弹簧滞后值与当前输入的差。两者都按输出参数的实际单位填写。`frequency` 以 Hz 计，调低会跟得慢，`damping` 越高回摆越少。编辑器“分部次级运动”会按 `part` 统一调节。耳尖和单束头发可以不同步，不能通过移动耳根、发根来增加摆幅。
- `attachments` 保留中立搭接量，让目标根部跟着来源表面位移。耳根看与其实际相接的发层。月牙夹、月牙链、胸针、胸针坠、腰链分别确认挂点。每层只挂一次，不能形成环。刚性金属绕根旋转，衣料和皮肤共用一层时，把网格变化限制在布料鼓起处，腕口、手掌和指尖保持原形。
- `contacts` 用于上臂姿态图与披肩开口之间的接触。每项写 `source`、`target` 两个同格式图层 UV 点，另写 `x`、`y` 两个绑在目标层上的独立位移参数。让里衬和前后花边共用接触位移，领口权重为零。核对来源隐藏、抬起、换掌和放下四种情况。实时骨架仍通过 `covers` 处理肩部遮挡。
- 裙摆用 `set-skirt-physics` 单独配置。输入轴为 `travel/roll/drop/step`，每项有 `parameter` 或 `joint` 及 `weight`。输出有 `parameter/channel/depth/side/gain`，横摆、起落、倾斜、收展、花边颤动和侧缝搭接对应 `swing/lift/tilt/spread/flutter/overlap`。短裙深度接近 0，长裙末端接近 1，画面左、中、右分别用 -1、0、1。不能让后衬盖住腿或让前侧褶露出腿根。

先看相同身体输入下的差异，再看没有任何被动轨道的新表演。视线可先移向目标，头转过去后肩膀才跟上，点头时手臂有自己的惯性。静止段看挂点是否滑动，换方向看两侧是否有各自的延迟。测试中只调了身体参数不等于真实摄像头已经验收。PuppetLoom 实时输入用独立的 `CalmMotionController` 连续采样，换源时重置。Cubism motion3 会采样已有动作的跟随参数，外部运行时不自动具备实时求解和表面固定能力。

## 怎么判断换动作成功

先固定绑定和同一套响应，给未参与制作的动作只做常规校准。禁用原动作轨道，不额外写单帧角色参数。对着输入骨架看动作方向、停顿和切换。按动作涉及的部位抽看交叉手、肩口、膝内侧、鞋底、前后裙和急停发梢。出现异常时先区分原始关键点漂移、关节映射、网格遮挡和原画缺面。解决引擎问题后用同一输入重放，说明改过的部分。真机摄像头、录像提取的关键点和模拟关键点要分别说明。正面立绘的这项验证不能证明背面、任意大侧转、精细指形或其他运行时导出已经可用。

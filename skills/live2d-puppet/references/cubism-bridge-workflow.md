# Cubism 官方格式桥接

## 直接导出 CMO3 / MOC3

用户要求一键双格式导出时，使用这一条路线，不要要求先在 Editor 重新建模。首次在 PuppetLoom 根目录运行 `node scripts/setup-cubism-exporter.mjs`，使用固定版本的 PSD2Live/Umamo 依赖；随后通过包装脚本调用：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 cubism export --project E:\Puppets\Character --output E:\Puppets\Character-cubism --editor-version 5.3 --runtime-version 5.0 --json
```

工程目标默认 Editor 5.3.01 起，运行时目标默认 SDK 5.0；两者独立选择。保留源 revision、指纹、参数 ID 映射、输出文件及 `export-status.json`。图集按原像素组成二次幂页面，不能把小图层 PNG 直接当 Cubism 图集。导出只转换当前造型，不自动修复原项目的错误造型；原程序化层级转换为可编辑网格关键形。

返回 `awaiting-visual-review` 后，用 `node scripts/check-native-export.mjs <导出目录> <项目目录>` 运行本机官方 Core，对照顶点、透明度、UV、拓扑和实际导出图集的画面。在目标 Editor 中打开、检查和另存 CMO3，再通过 Editor 导出 MOC3；把其 model3 路径追加到上述命令，检查 `qa-editor` 中的九向与闭眼对照。不要重排图集后仍按原 UV 逐值比较。原画贴图位置与动作关键形必须分别保留，不能用变形后的默认网格反推原画位置。不能拿同一转换库自己读回成功，或只拿原纹理重画成功，代替真正导出文件的视觉验证。`cubism verify` 也不代表画面通过。

### 发束交付与其他动态部件

先查 `export-status.json` 的 `hair`。兼容字段 `hair.layers[].role` 也记录耳朵、头饰、衣裙、尾巴、配饰。新接入可用 `attachPixiDynamics` 或 `createDynamicsDriver`，也可沿用下方函数名。有可动的前发、侧发、后发或呆毛时，直接导出会在 CMO3 和 MOC3 里写入独立混合形变。保留同次导出的参数映射、动作、物理和 `puppetloom/hair` 目录。旧模型缺少形变时，按原修订重新导出到新目录。只换物理文件无法补回形变。若新导出也没有 `hair`，先查可见性、头发物理开关、固定权重及柔性部件是否已接管全部顶点。

- **预制动作或待机**。从 model3 播放登记的 Motion3，保留 Physics3。动作已有对应的混合形变曲线。没有自动播放动作时会补 `PuppetLoomHairIdle`，并注册为 `Idle`。每一帧保留原有轨迹。循环重播时由宿主从上一帧淡入，时长见 `hair.motions[].loopFadeInSeconds`。保留参数状态并开启循环淡入，避免硬重置。
- **面捕、指针或任意实时输入**。在可信的本次导出目录中加载 `puppetloom/hair/driver.mjs`。Pixi 的 `Live2DModel` 加载后调用一次 `const hair = attachPixiHair(model)`，卸载前 `hair.detach()`。自行控制 Web Core 时改用 `const hair = createHairDriver(model)`，每帧按动作和输入、物理、`hair.update(累计秒数)`、`model.update()` 的顺序执行。暂停时冻结时间，重播时 `hair.reset()` 并从零计时。两种接法选一种。实时驱动覆盖程序化形变曲线值，保留头身和物理参数。只支持标准文件的宿主可以播放预制动作，自由跟踪时无法靠 Physics3 单独恢复每束风动和随机呆毛。

### 导出后的运动对照

PuppetLoom 原生导出可在无界面的本机 Web Core 与 Pixi 物理框架中复测。使用本机已有且与模型兼容的 live2dcubismcore.min.js 和 pixi-live2d-display/dist/cubism4.js 路径，也可用 PUPPETLOOM_CUBISM_CORE、PUPPETLOOM_CUBISM_FRAMEWORK。缺少宿主时明确写明未实测。

```powershell
& .\scripts\invoke_puppetloom.ps1 cubism compare-motion --project $project --export $exportDir --layer $layerId --clip stop --hair-mode live --core $webCore --framework $pixiCubism --json
& .\scripts\invoke_puppetloom.ps1 cubism compare-motion --project $project --export $exportDir --layer $layerId --motion $motionId --core $webCore --framework $pixiCubism --json
```

工具按同一修订加载源工程和导出的实际模型。每次指定一种输入。`--clip` 和 `diagnose motion` 共用动作，默认在有发束驱动时自动运行导出的 JS。用 `--hair-mode off` 保留模型和物理，仅关闭程序化驱动，便于对照。`--motion` 取 `hair.motions[].id`，默认用宿主直接播放原生曲线，不加载实时驱动。需要比较实时覆盖效果时显式指定 `--hair-mode live`。

新选项 `--dynamics-mode` 和 `--hair-mode` 用法相同。对照眼睛时用实际登记的 `--motion action-double-blink`，单测 `--clip blink` 会同时写左右眼。对照两态口型用 `--motion action-short-talk` 查闭嘴和张嘴两层，分别看 `outsideOpacityTolerance` 和 `notBothVisible`。两端都隐藏的时段无需比较顶点。

先查 `hairMode`、`hairParameters` 和 `notBothVisible`。报告真实顶点总偏差 `playbackPixels` 和超过原导出容差的帧段 `outsidePlaybackTolerance`。程序化运动原幅度见 `proceduralMotionPixels`，扣除宿主实际形变参数后剩余的差异见 `unparameterizedMotionPixels`。再用 `parentMotionPixels`、`physicsOutputErrors`、`physicsEffectPixels` 和 `geometryAtHostParametersPixels` 区分主动作、弹簧与网格插值。峰值可能出现在不同帧，不要相加。循环动作先比较完整首轮，再看 `loop.boundaryStepPixels` 和 `loop.frameStepPixels` 判断重播是否突跳。循环播放会重复风动，需要持续变化时接实时驱动。`--preview-physics` 只在内存试算新版物理映射，不能算作旧文件实际表现。其他宿主按目标环境验收。

用户需要运行模型或反馈导出后动作不同，再按交付目标选择相关动作。原生和桥接路径都从最终 model3 实际引用的 moc3、图集和 physics3 取证。先核对源 revision、实际参数映射、默认值、正负方向、缩放、眨眼开闭约定及左右绑定。原生导出的参数 ID 和数值单位可能与标准示例不同，按本次映射转换输入，不能硬套 ParamAngleX，也不能把同一份数值直接送进两个模型。

先看不带物理的中立、半程、端点和目标组合，定位眼皮、嘴和脸部造型。若只有导出后缺线，按图集真实放置位置看该层纹理、UV 三角形及裁剪关系。两边恰好少了同一笔时要回查源纹理，参见 `motion-and-coverage.md`。源项目的局部 UV 工具不能检验 MOC3 内部缓冲。

运动验证使用实际加载 physics3 的目标宿主。选择源模型能复现的同一段歪头、急停或说话动作，统一时间步、预热、画幅和实际输入，排除宿主自动眨眼、随机待机与额外面捕。不要把源模型算好的物理输出当成输入。看发根、发梢相对摆幅、峰值时间、停止后回正，以及眨眼和口型叠加。程序化风动和弹簧转换可能有差异，输入被截断、通道缺失和物理未加载分别报告。只有手动试看时注明定性观察。Core 静态采样、目录验证和源项目的离线诊断都无法单独证明目标宿主的物理表现。若用户只要工程文件，按工程范围验收。


以下章节仅描述原有 Editor API 交接路线，不能把其顶点写入限制套用到直接编码导出。


这条流程用于把 PuppetLoom 项目交给 Live2D Cubism 官方运行时，不替代 PuppetLoom 自身项目，也不绕过 Cubism Editor。公开 JSON 可以由 PuppetLoom 生成、合并和检查；专有 `finalize` 的输入 `.moc3` 必须由 Cubism Editor 官方导出。Cubism Core 是读取运行库，不是公开的 moc3 编译器。

## 能力和停止边界

PuppetLoom 可以生成 `.exp3.json`、`.motion3.json`、`.physics3.json` 和 `.cdi3.json`，读取并合并 Editor 导出的 `.model3.json`，复制其 moc、纹理和其它引用，并检查引用边界、缺失文件、JSON、纹理解码和 `MOC3` 文件头。它也可以连接 Editor External API，读取授权、模型、参数和对象，在一个可回滚事务中同步参数、参数关键点及 API 公开的 ArtMesh/变形器属性。

External API 1.1.0 当前没有写入 ArtMesh 顶点坐标或 Warp 控制点坐标的操作，也不能完整表达 PuppetLoom 的程序化面部表面、网格位移、平移和非等比缩放。遇到这些内容时，`plan` 必须输出 blocking issue，默认同步在 `EditBegin` 前停止。不能把“参数已经创建”“model3 引用有效”或“MOC3 文件头存在”说成网格已经转换或视觉已经等价。

`--allow-partial` 会同步仍可写的参数和属性，同时留下网格由用户在 Editor 中完成。只有用户明确接受这个结果边界时才使用；返回的 `partial: true`、blocking 和 warnings 进入交付记录，不能在汇报时省略。

## 版本、授权和输入

结构同步要求 Editor 支持 External API 1.1.0；当前对应 Cubism Editor 5.4 alpha 或后续提供同一 API 的版本。5.3.03 可以检查连接、读取参数、临时预览、清除预览、验证文件和打开 Viewer，但不能执行 1.1.0 结构编辑。先用 `editor inspect` 读取实际能力，不只根据安装目录猜版本。

首次连接需要在 Editor 的“外部应用程序集成的设置”中启用服务并授予 Allow；结构同步还要授予 Edit，当前模型必须处于 Modeling 模式。PuppetLoom 不自动安装 Editor/SDK、不替用户接受许可，也不分发 Cubism Core。授权 Token 默认属于 `%LOCALAPPDATA%\PuppetLoom\cubism-editor-token.txt`，CLI JSON 不输出 Token；用户需要其它位置时传 `--token-file`。

桥接的必要输入是一个已经验证的 PuppetLoom 项目。最终导出还需要 Cubism Editor 从对应角色正式导出的 `.model3.json`、`.moc3`、纹理及其侧车。ArtMesh 最好与原 PSD 图层同名；名称不能唯一匹配时严格同步停止，不猜目标对象。

## 先分析，不先承诺

统一通过包装脚本调用：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 cubism plan --project E:\Puppets\Character --json
& <skill>\scripts\invoke_puppetloom.ps1 cubism prepare --project E:\Puppets\Character --output E:\Puppets\Character-cubism-work --json
```

`plan` 不写文件，先读取当前有效 revision，返回参数映射、binding 覆盖、expression/motion/physics 数量和 issues。`strictReady: true` 只表示当前 PuppetLoom 内容没有已知 blocking；它仍不代替 Editor 导出和 Viewer 检查。`prepare` 输出必须是尚不存在的新目录，生成映射、兼容报告和 JSON 侧车，不生成 `.moc3`。`puppetloom/cubism-bridge.json` 是本次桥接记录。

只要用户问“能否兼容”或“还缺什么”，运行 `plan` 后解释实际覆盖即可，不需要先启动 Editor。只有用户要求检查一个已有官方运行时文件时，可以直接运行 `cubism verify --model <model3.json> --json`；这不需要 PuppetLoom 项目。

## Editor 检查和参数预览

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 cubism editor inspect --json
& <skill>\scripts\invoke_puppetloom.ps1 cubism editor preview --project E:\Puppets\Character --pose left --json
& <skill>\scripts\invoke_puppetloom.ps1 cubism editor preview --project E:\Puppets\Character --pose blink --json
& <skill>\scripts\invoke_puppetloom.ps1 cubism editor clear-preview --json
```

`inspect` 的 `approved`、`editApproved`、`editApiAvailable`、`modelUid`、`editMode`、parameters、objects 和 warnings 决定下一步。`preview` 使用稳定的 `SetParameterValues` 临时缓存，可检查 `neutral/left/right/up/down/blink/mouth`，不修改模型文件；检查完成后运行 `clear-preview`。

## 严格事务同步

支持 API 1.1.0 且权限、模式和当前模型都正确后运行：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 cubism editor sync --project E:\Puppets\Character --json
```

同步前再次读取计划和 Editor 当前结构。同 ID 参数范围或默认值不一致、目标 ArtMesh 不能唯一匹配、项目包含不可写几何或程序化变形时，严格模式停止，不静默改写。真正写入时全部操作位于一个 `EditBegin/EditEnd` 事务；任一步失败以 `EditEnd { Cancel: true }` 回滚。成功结果记录 applied/skipped operations，失败不能靠部分 Editor 状态冒充完成。

## 标准参数映射

| PuppetLoom 语义 | Cubism 参数 | 换算 |
| --- | --- | --- |
| head-yaw / head-pitch / head-roll | `ParamAngleX/Y/Z` | 原值乘 30 |
| body-sway / body-pitch / body-roll | `ParamBodyAngleX/Y/Z` | 原值乘 10 |
| gaze-x / gaze-y | `ParamEyeBallX/Y` | 原值 |
| breath | `ParamBreath` | 负值裁到 0 |
| blink | `ParamEyeLOpen`、`ParamEyeROpen` | `1 - value` |
| mouth-open | `ParamMouthOpenY` | 原值 |

自定义参数使用稳定的 `ParamPuppetLoom...` ID。命名表情以默认值为基准生成 Add 差值；行为轨道生成 motion 曲线；PuppetLoom 参数弹簧只能转换成 physics3 的近似，必须在 Viewer 中复核幅度和响应。

## Editor 导出后的最终目录

同步并人工补齐不可写网格后，由 Cubism Editor 使用官方导出生成 moc、model3 和纹理。不要用占位 moc 或手写二进制替代。然后整理到一个尚不存在的新目录：

```powershell
& <skill>\scripts\invoke_puppetloom.ps1 cubism finalize `
  --project E:\Puppets\Character `
  --editor-model E:\CubismExport\Character.model3.json `
  --output E:\Puppets\Character-cubism-runtime `
  --json

& <skill>\scripts\invoke_puppetloom.ps1 cubism verify --model E:\Puppets\Character-cubism-runtime\Character.model3.json --json
& <skill>\scripts\invoke_puppetloom.ps1 cubism open --model E:\Puppets\Character-cubism-runtime\Character.model3.json
```

`finalize` 不改 Editor 导出目录、不覆盖现有目标。它在旁路暂存目录复制全部原引用，合并 PuppetLoom expression、motion、physics 和 display-info，通过结构验证后才发布；失败时返回并保留暂存路径，不能把它当作成功目录。

`cubism verify` 只证明 model3 Version、目录内引用、JSON、纹理和 MOC3 文件头成立，不能读取 moc3 内部顶点或证明视觉等价。最终还要在 Cubism Viewer 中实际打开，检查中立、左右、上下、眨眼、嘴部、已有表情、动作和物理。若 `strictReady: false`，只有用户明确接受的 partial 范围可以交付，不能改称完整官方模型转换。

## 交付记录

向用户返回 PuppetLoom 项目路径和 source revision、Editor/API 状态、兼容计划路径或 JSON、`strictReady`、blocking/warning、同步是否 partial、Editor 官方 model3/moc3 来源、最终 model3 路径、`verification.valid` 和 Viewer 实际检查结果。结构验证与视觉验收分开写；尚未安装支持 1.1.0 的 Editor、未授予 Edit、未由 Editor 导出 moc3 或未看 Viewer 时，准确停在对应边界。

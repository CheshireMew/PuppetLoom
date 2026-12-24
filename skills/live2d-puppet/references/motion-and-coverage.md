# 同动作复查与缺线诊断

先说清要复现的现象。例如“左转急停后，画面右侧发束穿过脸颊”。从 `history` 选修改前的可用版本和候选版本，在同一规范项目中用 `describe --layer <id> --revision <n>` 确认部件、根部、遮挡对象及已接受的保护区。只读分析不创建 revision。已有画面能作判断时直接使用，不额外生成整套报告。

## 选证据

### 从已保存的动作排查

```powershell
& .\scripts\invoke_puppetloom.ps1 diagnose action --project $project --revision $rev --behavior $action --json
& .\scripts\invoke_puppetloom.ps1 diagnose visibility --project $project --revision $rev --layer $layerId --rect "640,840,140,230" --behavior $action --at 1.2 --png detail.png --json
```

`action` 以 60 Hz 推进保存的动作、自动播放轨道及模型物理，列出主动控制 `primary`、自动响应 `automatic`、动作或关联表情涉及的输出 `authoredOutputs`。后者提示需核对的竞争来源。看 `min/max`、首次偏离中立的 `firstChange`、最大偏离的 `peakTime` 和主动视线变化 `animatedGaze`。常量零也可显式占用参数。只看控制量无法证明绘制结果。独立回放不叠加摄像头、随机待机和程序化风动。

`visibility` 的选区用**原画布像素**，位置取自动作出错帧。省略动作和秒数即检查中立。按需输出的三联图从左到右是目标层、实际合成、跳过该层绘制的合成，保留原有遮罩。图写入项目 reports，文件名不能重复。按绘制顺序和透明度估算前景对目标层的遮挡，`coveredBy` 给出遮挡层，`visibleFraction` 表示经过裁剪后还有多少目标 Alpha 可见。非正常混合需要另看合成颜色。未绘制、透明度为零或区域无采样时可见比例为空，不能当作完全遮挡。

先看饰品单层还在不在，再查刘海顺序。腿应穿过前裙与后衬之间，手臂应从前后花边之间伸出。若隐藏肢体后仍有肤色或袖色，检查服装贴图。只有前后层确实画在一起或遮挡下缺画时才拆层补件。对照中立、抬起、回落时最容易露底的局部。查网格是否漏掉原始纹理另用下文的 `coverage`，两条命令的坐标系不同。

### 两版比较

| 问题 | 优先使用 | 能说明的范围 |
| --- | --- | --- |
| 哪个部位改了 | `compare --project <项目> --from <旧> --to <新> --output <新目录> --json`、本次分部对照 | 固定姿态和局部外观变化 |
| 在什么时刻出错 | 已有 4×4 `focusMotionSheet`，按需从 `focusMotionManifest` 找原帧 | 新版清单含 60 Hz 播放器计算的前后轨迹，每五帧取一张图。旧清单缺少 controller 字段时只作姿态参考 |
| 两版在相同驱动下有何变化 | 下面的 `motion`，一次指定一层、一段动作 | 同时间步的实际控制器和模型求值。可按需看指定帧的离线合成 |
| 满幅转头或急停局部折叠 | `correctedFrames`、`firstCorrection`、`fallbackFrames` | 先定位三角形，再看是否启用整层退让。`limitedFrames` 单独记录柔性轴限幅 |
| 单层有线，画面却缺线 | `author inspect-shape` 和下面的 `coverage` | 局部纹理内容与 UV 覆盖。另查遮罩、顺序、透明度和动画 |
| 实际播放是否自然 | 用户允许的正常速度连续证据 | 观察进入、停留、反向、回中和相邻部件。离线几何无法证明实时帧率或观感 |

先从 `capabilities --json` 确认 `diagnose` 的实际选项。下面在 Skill 目录运行，变量来自本次任务。诊断使用两个已保存版本的真实控制器与渲染核心，默认只返回数据。

## 复现连续动作

```powershell
$common = @('motion', '--json', '--project', $project, '--layer', $layerId, '--from', $before, '--to', $after, '--clip', 'stop')
& .\scripts\invoke_puppetloom.ps1 diagnose @common
```

| clip | 输入 | 看什么 |
| --- | --- | --- |
| `blink` | 2 秒，视线移动、双眼闭合、分别闭眼 | 睫毛厚度、遮罩、眼角。缺左右独立控制时只评价实际生效的双眼闭合 |
| `turn` | 4 秒，左右一周、俯仰两周 | 半程脸颊、斜向下巴、眼角、颈部、发际线 |
| `tilt` | 5 秒，两侧歪头各保持约 1.4 秒再回正 | 稳定后的垂落、发根附着和后发覆盖 |
| `stop` | 4 秒，横转、急反向、回中并停住 | 峰值时刻、延迟、回弹与残余偏移 |
| `speech` | 3 秒，张闭口叠加眨眼和横转 | 口腔穿插、嘴部跟脸、停口复位。真实麦克风或音素识别另验 |
| `full` | 28 秒，眨眼、转头、歪头、两次急停、说话和收尾 | 检查段间积累，控制器在整轮内只初始化一次 |

每次调用独立从新控制器开始，同种子、同画布、每秒 60 步，预运行 60 步后从帧 0 计时。只注入主动作，身体跟随、风和次级响应由现有控制器计算。各段不能拼称一次连续长回放。不要改 Take 的项目或 revision 身份强行重放。实际播放用双方相同的画幅、速度、时长和输入，有一边只能看自主播放时明确说明证据范围。

先看 `features`、`envelope` 和 `appliedRanges`，确认目标通道真实生效。请求的动作会经过跟随、限制和功能开关。即使两边均为零且完全一致，缺失的动作也没有经过验证。比较工具逐帧核对主动作、图层是否参与绘制及纹理路径、UV 和三角形索引。只有 `comparison.comparable` 成立才解释 `added/cleared`。有 `blockers` 时分别查看两版，不拿缩小动作、隐藏部件或网格重排当作修复。刻意调整主动作速度时，分别说明相同驱动下的实际响应和匹配姿势下的形状差异。

`events` 统计“帧、三角形、问题类型”的组合。区间两端均计入，`hiddenFrames` 表示未绘制或透明度为零，其他图层遮住的区域仍可能参与计算。依据原网格方向检查翻折、退化、非有限值及面积低于原来 8% 的三角形。异常是定位线索，逐帧采样无法覆盖两帧之间的所有路径。网格中间夹了一道缝时先看同一位置的最终合成。被完全遮挡、采样线没穿过部件、画面无法辨认都记为缺测，不能记为间隙为零。

## 定位到同一帧

只在需要解释异常时加参数，沿用同一组 `$common`。帧号从 `comparison.added.first.frame`、`issueFrames`、运动峰值或观察到的时间取得。已能定位时可以首次调用就选帧。

```powershell
& .\scripts\invoke_puppetloom.ps1 diagnose @common --frame $frame --png $newPngName
```

`--frame` 返回该帧的请求值、实际值、透明度及异常三角形。加 `--png` 会在当前项目 `reports` 写一张新 PNG，文件名不能含路径，已有文件不会覆盖。左列是旧版，右列是新版。按需加入以下可选参数。

- `--anchors "根U,根V,梢U,梢V"` 使用该图层纹理的归一化 UV。先依据实际图层图像和网格选同一束的两个受覆盖点，避开透明边和干扰发束。画布坐标须先换算到纹理坐标。没有覆盖就重新定位，不能把最近的另一束当作测量点。`relativePixels` 是相对首个绘制帧的根梢向量变化，单位为原画布像素，保留方向。它消除了共同平移，仍包含整体旋转、透视、风与弯曲。用 `selected.anchors` 另看发根相对头骨的位移。
- `--video $newMp4Name` 输出 30 fps 并排回放，可用 `--ffmpeg $ffmpeg` 指定编码器。PNG 与 MP4 均使用项目 reports 目录内的新文件名。看正常速度时也检查停住的时刻和回中。
- `--seam "$adjacentId,y,$canvasY"` 沿水平线检查两层三角形之间的最短距离，竖线用 x。查看 `missing`、`separated` 和 `maxGap`。相邻层本来就分开、存在遮罩或同一行多段不相连时，要回看局部合成。
- `--contact "$u,$v,$floorY"` 跟踪脚底 UV 到原画水平地面的距离。正值悬空，负值穿过地面，`slide` 是相对第一帧的最大水平漂移。只在应落地的片段作接触判断。
- `selected.flex.angles` 拆出重力和惯性，`appliedDegrees` 是角度上限内的请求值。网格安全限制另看 `scale`、`triangle`、`limitedFrames` 和 `worstLimit`。常触限时检查固定段、半径和网格。
- `--mute-output <参数ID>` 使用 `author inspect` 的 `outputParameterId`。柔性轴把延迟值替换为当前驱动，保留重力。其他通道临时置回默认值。只在某一版存在时，另一版标为 absent 并重复原帧。PNG 上排正常，下排为单项干预。`maxVertexPixels` 给出该输出对目标层顶点的最大直接影响，`atLimit` 为触限区间。它不重算下游链，也不能代表全部物理关闭。直接输入与滞后输出相抵消时，单独置零会破坏这对关系，仅用来定位，不能照搬到模型。仅有程序化发束、没有对应输出时省略此选项。

## 局部纹理缺失

先查原画和 PSD 单层，再看 `author inspect-shape` 的 texture、sourceView、meshView、compositeView。若项目纹理已经缺内容，检查拆件和导入清理。仅当纹理仍有线条且怀疑网格遗漏时运行下列命令。

```powershell
& .\scripts\invoke_puppetloom.ps1 diagnose coverage --json --project $project --layer $layerId --revision $revision --rect "$x,$y,$width,$height"
```

矩形以该层原始纹理左上角为零点，单位为整数像素。只量可疑小块。默认统计 Alpha 至少为 1 的像素，可用 `--alpha` 指定 1 到 255 的阈值并说明原因。工具按离线采样坐标检查像素中心是否落在任一 UV 三角形内，`examples` 最多列出八个遗漏位置。加 `--png $newPngName` 只输出选区，亮粉色标出有色但未覆盖的位置。

- `no-alpha-at-threshold` 表示选区没有达到阈值的内容。先排除选错区域、透明抗锯齿和预期空白。
- `inspect-uv` 提示潜在漏网。对照未增强合成和目标尺寸，确有可见断线时再局部调整网格并保留 UV、权重和其它关键形。
- `covered-at-sampled-centers` 时沿中立、出错姿态、最终合成检查局部形变、裁剪层、绘制顺序和透明度。若仅导出后出现，转 `cubism-bridge-workflow.md` 核对实际图集和运行模型。

返回结论时说明哪一版、哪一层、哪一段或哪块区域、看到了什么以及还缺什么证据。工具的 `ok` 只说明测量完成。仅修已确认的原因，再用同样条件复查，保留已接受的其它结果。

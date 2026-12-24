# 原声驱动与口腔拆件

用户要求说话、音素识别或对齐视频原声时，优先保留原片时间轴和原闭口画。先试听素材并找出对白、吸气、音乐和动作音效。记录听到的发音用于复核，自动对照组只读音频。不要把手调版的口型关键帧、台词、发音时间或参考视频的嘴部运动交给自动组。

## 选用与素材相符的绑定

普通双图项目继续使用闭口与张口两态。已明确要求精细对白时，将六件画在同一画布的实际位置，按下表命名。导入时需要六个可见且各自唯一的图层，缺件先修图。已有工程需要保留身体绑定，重建源图层对应关系并迁移原动作，不能只替换纹理目录。保留可恢复的旧版和原始资料。

| PSD 图层名 | 部件 | 检查 |
| --- | --- | --- |
| `mouth-rest` | 原始闭口 | 静音恢复原图，脸上不能留第二条嘴线 |
| `mouth-cavity` | 口腔底色与深处阴影 | 开口时上下唇连续，转头时保持在脸上 |
| `mouth-tongue` | 舌头 | 受口腔遮罩裁切，下颌下降时露出 |
| `mouth-teeth` | 上齿 | 受同一遮罩裁切，靠上唇，闭合时不露白 |
| `mouth-upper-lip` | 上唇与嘴角 | 圆唇时嘴角内收，横展时唇线保留厚度 |
| `mouth-lower-lip` | 下唇与高光 | 顺下颌移动，检查嘴角接缝和微小开口的抖动 |

导入后用 `describe --project <项目> --layer <ID> --json` 确认每层的 `mouthPart`、`clipLayerId`、有效顺序与网格。核心 API `bindMouthParts(project, ids, restLine)` 也可以用确定的图层 ID 和归一化闭口中心绑定，写入可编辑的关键形。该函数会重建指定六层的语音绑定，保留头部和其它动作绑定。若拆件没有继承相同的头部关键形，先按原嘴的枢轴、变形器和网格位置转移，不能直接复制顶点编号。下巴跟随在脸部单独做局部衰减，鼻尖、耳根、发根应保持稳定。

## 在本地运行

从仓库根目录执行。先看 `capabilities --json` 中的 `author lip-sync`。分析器使用 FFmpeg 和已安装 numpy、onnxruntime 的 Python。模型目录需要 [Silero VAD](https://github.com/snakers4/silero-vad) 的 `silero_vad.onnx` 以及 [多语言音素模型](https://huggingface.co/onnx-community/wav2vec2-lv-60-espeak-cv-ft-ONNX) 的 `onnx/model_quantized.onnx` 和 `vocab.json`，三者放在同一目录。音频在本地解码为 16 kHz 单声道。可以设置 `PUPPETLOOM_PYTHON`、`PUPPETLOOM_FFMPEG`、`PUPPETLOOM_SPEECH_MODELS` 或显式传入路径。

```powershell
$cli = '.\skills\live2d-puppet\scripts\invoke_puppetloom.ps1'
& $cli author lip-sync --audio $inputVideo --model-dir $models --python $python --ffmpeg $ffmpeg --out $analysis --json
& $cli author lip-sync --cues $analysis --project $project --behavior $action --json
& $cli author lip-sync --cues $analysis --project $project --behavior $action --apply --json
```

`--out` 只写新文件。直接从 `--audio` 写入也可以。`--cues` 接受按时间排序且互不重叠的秒级音素，例如 `{"duration":1,"cues":[{"phone":"o","start":0.1,"end":0.3},{"phone":"m","start":0.3,"end":0.4}]}`。复用自动分析时保留原有能量与置信度。人工修过的文件单独标记。低置信度过渡 `labialTransition` 只是圆唇提示，不能计作识别出的音素。没有人声时不改项目。麦克风走低延迟的频谱估计，离线音素分析的准确度不能直接套用到麦克风。

`--behavior` 指定已有动作时默认 `--replace speech`，只在对白区间及两侧最多 80 毫秒内混合更新语音轨道，保留前后的无声笑和其他嘴部动作。相隔不超过 240 毫秒的音素合为一句，双唇音仍可闭合。先核对 `speechWindows`、`created` 和 `durationClipped`。若换掉整段旧台词，且已确认没有要保留的无声表演，显式用 `--replace all`，避免旧台词残留。新 ID 创建独立动作。偏移用 `--offset`，负值裁去开头。检查自定义唇宽、下巴和表情有无重复驱动。只有 `--apply` 才写入修订，先看草稿状态。演示视频按同一时间轴合入已获准使用的原声。

个别音被识别错时，可在单独的 `--cues` 文件里保留原 `phone` 并给该段写 `"viseme":"u"` 等口型提示。可选 a、i、u、e、o、closed。仅在已听清的地方使用，`annotatedCues` 非零时说明人工标注数量，不能算作模型独立识别。不要把所有 s 都改成圆唇。

从同一头部姿态对照闭口和不同元音，检查上唇相对鼻尖是否漂移。张口上沿依原画和参考单独确定，避免沿用闭嘴笑线造成凹陷、两端拖线和尖角。小幅张口检查残留闭口线，最大开口检查牙齿亮边、下唇和下巴。无声表情、麦克风静音、旧动作残留要分别判断。

## 对照与局部形变

重新打开目标修订，比较同一角色、同一时间和镜头下的正常速度、半速与局部帧。检查起音、双唇音完全合口、短元音、圆唇、长音衰减和回到静音。全身确认原身体节奏与遮挡。把音素猜错、口型曲线问题和拆件瑕疵分开报告。只在有对应证据时给出时间差，不能把开口参数值当成像素高度。

服装、腿部或饰物局部被扯歪时，先核对图层遮挡、挂点、运动方向与关节曲线。布料松紧和跟随应分别绑定，短裙、长裙和里衬各有自己的滞后。若只有鞋扣、胸针或刺绣变形，用 `author preview/apply` 的 `set-rigid-regions` 操作。下例参数只示意坐标单位。

```json
{"op":"set-rigid-regions","layerId":"layer-id","regions":[{"center":{"x":0.5,"y":0.6},"inner":10,"outer":32,"strength":0.75}]}
```

中心为静止画布归一化坐标，内外半径为画布像素，强度在 0 到 1 之间。该操作替换目标层的整个区域列表，先读取并保留已有项。区域内需要足够多的网格顶点。局部拟合让装饰随衣料平移和旋转，外圈平滑衰减，保留钉住的顶点。不能用它把整个关节或整片裙摆锁住。

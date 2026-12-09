# image-toolbox

本地、离线、单文件的图片处理工具合集。全部在浏览器里运行，图片不会上传到任何地方。

| 工具 | 产物 | 用途 |
| --- | --- | --- |
| 图片压缩 | `dist/imgcompress.html` | 批量无损压缩 / 强效压缩（每张 ≤ 500 KB） |
| HEIC → JPG | `dist/heic2jpg.html` | 批量把 HEIC 转成高质量 JPG |

## 构建

```bash
npm install
npm run build
```

产物在 `dist/` 下，都是单文件，双击用浏览器打开即可。也可以不在本地构建：每次推送到 `main`，GitHub Actions 会自动构建，并把两个 HTML 作为 Artifact 提供下载（Actions → 最近一次运行 → Artifacts）。

Termux 等环境里浏览器打不开 `file://` 时，可在 `dist/` 目录执行 `python -m http.server 8000`，再访问 `http://localhost:8000/imgcompress.html`。

---

# 图片压缩（imgcompress）

拖入、点击选择或直接粘贴图片即开始处理，界面有两个开关：压缩模式（无损 / 强效），界面模式（明亮 / 纯黑 AMOLED，默认跟随系统，选择会被记住）。每张图片有缩略图和实时阶段提示，顶部有总进度条，可单张移除；同一批图片切换模式时，已处理过的结果直接复用。多张图片由多个 Worker 并行处理（最多 4 个，按文件总大小限流以防内存暴涨）。

## 无损压缩

不改变任何像素。处理结果已用 PIL 逐像素对拍验证。

| 输入 | 做法 |
| --- | --- |
| JPEG | 系数级无损转码：重建最优哈夫曼表，并尝试渐进式（谱段选择），取较小者。EXIF / ICC / XMP 等全部保留。体积通常 −3%～−7% |
| PNG | 解滤波 → 逐行重选滤波器 → 9 级 deflate；全不透明的 RGBA 去掉 Alpha，≤ 256 色的转为调色板（位深按颜色数压到 1/2/4/8）。辅助块（iCCP、gAMA、pHYs、文本…）原样保留 |
| BMP | 无损转为 PNG |
| WebP / AVIF | 浏览器内没有无损再压缩的手段，保持原样 |

强效模式下，若无损不可能达标（JPEG 超过上限 1.25 倍；没有降色可能的 PNG 超过 1.5 倍），会直接跳过无损尝试。

以下情况会**保持原文件**并给出原因：渐进式 / 算术编码 JPEG、JPEG 尾部带附加数据（动态照片、HDR 增益图，改动主图会使其偏移失效）、隔行 PNG、APNG、损坏或被截断的文件、重压缩后没有变小的文件。

## 强效压缩

目标：每张 < 500 KB（`LIMIT = 500000` 字节，按 1000 或 1024 换算都不超过 500 KB）。顺序是：

1. 先做上面的无损压缩，已达标就到此为止；
2. 仍超过上限：保持原尺寸，在质量 60%～98% 之间二分搜索“放得进上限的最高质量”（用编码器原始输出体积二分，只对最终候选做无损优化并校验，省时间）；
3. 质量 60% 仍放不下：按体积与像素数大致成正比估算，缩小尺寸后重复第 2 步，直到达标。

输出格式：JPEG→JPEG（保留 EXIF，方向已转正并复位）、WebP→WebP（浏览器不能编码 WebP 时转 JPEG）。PNG / BMP / AVIF 无透明时：色彩少的图先试 256 色调色板量化，否则转 JPEG；有透明时：照片类转 WebP，否则调色板量化（保留透明）。格式变化会在结果说明里标出。

有损路径的色彩会转为 sRGB，除 JPEG 的 EXIF 外元数据与附加数据都会移除。

## 不支持

HEIC / HEIF（请用 HEIC → JPG 工具）、GIF（动图会丢失动画）。

## 实现

- `src/engine.js`：无 DOM 的编解码内核（JPEG 转码、PNG 重压缩、PNG 量化），依赖 [pako](https://github.com/nodeca/pako) 与 [UPNG.js](https://github.com/photopea/UPNG.js)。
- `src/pipeline.js`：单文件流水线（嗅探 → 无损 → 强效有损阶梯），用 OffscreenCanvas 解码、缩放与编码，跑在 Worker 里；没有 Worker 或 OffscreenCanvas 时回退到主线程的 DOM canvas。
- `src/compress.template.html`：界面、Worker 池与调度。内核和流水线随页面内联。
- JPEG / WebP 有损编码使用浏览器自带的编码器。评估过换成 mozjpeg（WASM）：同等 SSIM 下体积约小 8%，但页面要多 335 KB、编码更慢，暂未采用。

## 开发

```bash
python3 test/make-fixtures.py   # 可选：生成结构样本（需要 Pillow，多扫描样本还需要 jpegtran）
npm test                        # 内核回归测试（node --test）：解码对拍，像素必须逐位相同
npm run build
```

测试用仓库自带的 jpeg-js / UPNG 解码做前后对拍。jpeg-js 编不出来的结构（重启间隔、灰度、4:2:2、非交错多扫描、16 位灰度、1 位、灰度+Alpha、4 位调色板）由 `test/make-fixtures.py` 现场生成到 `test/fixtures/`（不提交）；本地没装 Pillow 时这几个用例自动跳过，CI 会装好依赖、生成样本后再跑测试，再构建。

---

# HEIC → JPG（heic2jpg）

本地、离线、单文件的 HEIC → JPG 批量转换工具。

## 使用

构建产物是 `dist/heic2jpg.html`（约 1.2 MB，解码器和编码器都已内联）。双击用浏览器打开，拖入 HEIC 文件即可，可逐张下载或打包 ZIP。

## 关于“无损”

JPEG 本身是有损格式，HEIC → JPG 不可能数学意义上的逐像素无损。这里把损失压到最低：

- JPEG 质量 100，量化表全为 1
- 4:4:4 全分辨率色度，不做 4:2:0 降采样
- 原样写回 ICC 色彩配置（iPhone 的 Display P3 不会变灰）与 EXIF，并把方向标记重置为 1（libheif 解码时已把像素转正）
- 按原始分辨率解码，不缩放

输出体积通常是原 HEIC 的 3～6 倍。10-bit / HDR 图像会被解码成 8-bit。

## 失败时怎么排查

转换失败的文件会显示 libheif 的原始报错，以及文件诊断信息（格式、ftyp 品牌、项类型、大小）。已处理的情况：

| 情况 | 处理 |
| --- | --- |
| 后缀是 .heic，内容其实是 JPEG | 原样保留，不重新编码 |
| 内容其实是 PNG / WebP / GIF / BMP | 用浏览器原生解码后编码为 JPG（色彩转为 sRGB） |
| 内部是 AVIF 编码（libheif-js 未带 AV1 解码器） | 同上，走浏览器原生解码 |
| 多个顶层图像，第一张解码失败 | 依次尝试其余图像 |

仍可能失败的情况：相机直出的 10-bit 4:2:2 等 HEVC 扩展规格、超大图（几千万像素）在手机上内存不足、文件损坏或被截断。遇到时把失败行里的报错和诊断信息贴出来即可定位。

## 技术说明

- 解码：[libheif-js](https://github.com/catdad-experiments/libheif-js) 1.18.2（WASM，内联）
- 编码：[jpeg-js](https://github.com/jpeg-js/jpeg-js) 0.4.4 的编码器；构建时给输出缓冲打了补丁（普通数组 → 可增长 Uint8Array），大图更省内存
- ICC / EXIF：自行解析 HEIF 的 ISOBMFF 结构（`colr` 与 `iinf/iloc`），再作为 APP2 / APP1 段写入 JPEG
- 打包 ZIP：内置最小实现（仅存储，不压缩）

---

## 许可

仓库未附带许可证，由所有者自行决定。内联的第三方库各自遵循其许可证（libheif：LGPL-3.0；jpeg-js：BSD / Apache-2.0；pako：MIT；UPNG.js：MIT）。

# heic2jpg

本地、离线、单文件的 HEIC → JPG 批量转换工具。全程在浏览器里运行，图片不会上传到任何地方。

## 使用

```bash
npm install
npm run build
```

构建产物是 `dist/heic2jpg.html`（约 1.2 MB，解码器和编码器都已内联）。双击用浏览器打开，拖入 HEIC 文件即可，可逐张下载或打包 ZIP。

也可以不在本地构建：每次推送到 `main`，GitHub Actions 会自动构建，并把 `heic2jpg.html` 作为 Artifact 提供下载（Actions → 最近一次运行 → Artifacts）。

Termux 等环境里浏览器打不开 `file://` 时，可在 `dist/` 目录执行 `python -m http.server 8000`，再访问 `http://localhost:8000/heic2jpg.html`。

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

## 许可

仓库未附带许可证，由所有者自行决定。内联的第三方库各自遵循其许可证（libheif：LGPL-3.0；jpeg-js：BSD / Apache-2.0）。

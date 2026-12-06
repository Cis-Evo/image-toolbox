/* pipeline.js — 单文件处理流水线：嗅探 → 无损 → （强效模式）有损阶梯。
   跑在 Web Worker 里，用 OffscreenCanvas 解码 / 缩放 / 编码，主线程不被占用；
   没有 OffscreenCanvas 的环境回退到 DOM canvas（主线程）。依赖同作用域里的 ENGINE。
   process() 返回字节与元信息（不含 Blob），由调用方决定怎么交付。 */
const PIPE = (function () {
'use strict';

const LIMIT = 500000;          // 强效模式上限：< 500 KB（按 1000 字节计，用 1000 或 1024 换算都不超过 500 KB）
const QMIN = 0.60, QMAX = 0.98; // 有损质量搜索区间。QMIN 由真实照片实验定：全分辨率 SSIM 与 0.72 持平，但能多保留约三成分辨率

const hasOff = typeof OffscreenCanvas !== 'undefined';
const mkCanvas = (w, h) => { if (hasOff) return new OffscreenCanvas(w, h); const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const toBlob = async (c, type, q) => {
  try { return hasOff ? await c.convertToBlob({ type, quality: q }) : await new Promise((r) => c.toBlob(r, type, q)); }
  catch (e) { return null; }
};
const release = (c) => { c.width = c.height = 0; };
const ctx2d = (c) => c.getContext('2d', { willReadFrequently: true });

let webpOK = null;
async function canWebp() {
  if (webpOK === null) {
    const c = mkCanvas(2, 2); ctx2d(c).fillRect(0, 0, 1, 1);     // OffscreenCanvas 没有绘制上下文时 convertToBlob 会失败，必须先画点东西
    const b = await toBlob(c, 'image/webp', 0.8); webpOK = !!b && b.type === 'image/webp'; release(c);
  }
  return webpOK;
}

/* ---------- 画布工具 ---------- */
function scaledCanvas(bmp, tw, th, opaque) {     // 缩小幅度大时逐级减半，画质比一步缩到位好
  let src = bmp, sw = bmp.width, sh = bmp.height, tmp = null;
  while (sw >= tw * 2 && sh >= th * 2) {
    const nw = Math.ceil(sw / 2), nh = Math.ceil(sh / 2), c = mkCanvas(nw, nh), x = ctx2d(c);
    x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, nw, nh);
    if (tmp) release(tmp); tmp = c; src = c; sw = nw; sh = nh;
  }
  const c = mkCanvas(tw, th), x = ctx2d(c);
  if (opaque) { x.fillStyle = '#fff'; x.fillRect(0, 0, tw, th); }
  x.imageSmoothingQuality = 'high'; x.drawImage(src, 0, 0, tw, th);
  if (tmp) release(tmp);
  return c;
}
function alphaProbe(bmp) {                       // 缩小到约 1/16 后看有没有半透明/透明像素
  const w = Math.max(1, Math.round(bmp.width / 16)), h = Math.max(1, Math.round(bmp.height / 16));
  const c = scaledCanvas(bmp, w, h, false), d = ctx2d(c).getImageData(0, 0, w, h).data;
  release(c); for (let i = 3; i < d.length; i += 4) if (d[i] < 255) return true; return false;
}
function photoLike(bmp) {                        // 在原分辨率下抽样 10×10 个小块，数不同颜色
  const T = 24, c = mkCanvas(T, T), x = ctx2d(c), seen = new Set();
  const tw = Math.min(T, bmp.width), th = Math.min(T, bmp.height);
  for (let gy = 0; gy < 10; gy++) for (let gx = 0; gx < 10; gx++) {
    const sx = Math.floor((bmp.width - tw) * gx / 9), sy = Math.floor((bmp.height - th) * gy / 9);
    x.clearRect(0, 0, T, T); x.drawImage(bmp, sx, sy, tw, th, 0, 0, tw, th);
    const d = x.getImageData(0, 0, tw, th).data;
    for (let i = 0; i < d.length; i += 4) seen.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
    if (seen.size > 4096) { release(c); return true; }
  }
  release(c); return false;
}
async function makeThumb(file) {                 // 约 160px 的预览（JPEG 字节）；失败返回 null
  try {
    const b = await createImageBitmap(file, { resizeWidth: 160, resizeQuality: 'medium' });
    const k = Math.min(1, 160 / b.height), tw = Math.max(1, Math.round(b.width * k)), th = Math.max(1, Math.round(b.height * k));
    const c = mkCanvas(tw, th), x = ctx2d(c); x.fillStyle = '#fff'; x.fillRect(0, 0, tw, th); x.drawImage(b, 0, 0, tw, th);
    b.close && b.close();
    const blob = await toBlob(c, 'image/jpeg', 0.72); release(c);
    return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
  } catch (e) { return null; }
}

/* ---------- 有损阶梯：先保持原尺寸找最高质量，放不下再缩小 ----------
   为省时间：质量二分用“编码器原始输出体积”判断（按首次探测得到的“无损优化后/原始”比例换算），
   只对最终候选做一次真正的无损优化并校验，通常每个尺寸档只需 2 次优化而不是 7 次。 */
async function ladder(bmp, mime, opaque, exif, st) {
  const W = bmp.width, H = bmp.height, isJpg = mime === 'image/jpeg';
  const fin = isJpg ? (d) => ENGINE.jpegFinish(d, exif || null).data : (d) => d;
  let s = 1;
  for (let it = 0; it < 12; it++) {
    const tw = Math.max(1, Math.round(W * s)), th = Math.max(1, Math.round(H * s));
    if (tw < 16 || th < 16) break;
    st(it === 0 ? '探测质量…' : '缩小到 ' + tw + '×' + th + ' 后探测质量…');
    const cv = scaledCanvas(bmp, tw, th, opaque);
    try {
      const raw = async (q) => { const b = await toBlob(cv, mime, q); return (b && b.type === mime) ? new Uint8Array(await b.arrayBuffer()) : null; };
      const r0 = await raw(QMIN);
      let f0 = null;
      if (r0) {
        f0 = fin(r0);
        if (f0.length <= LIMIT) {
          const ratio = f0.length / r0.length, ok = (d) => d.length * ratio <= LIMIT * 0.997;
          let bestQ = QMIN, bestRaw = r0;
          st('提升质量…');
          const rh = await raw(QMAX);
          if (rh && ok(rh)) { bestQ = QMAX; bestRaw = rh; }
          else {
            let a = QMIN, b = QMAX;
            for (let i = 0; i < 5; i++) { const m = (a + b) / 2, d = await raw(m); if (d && ok(d)) { a = m; bestQ = m; bestRaw = d; } else b = m; }
          }
          let out = bestQ === QMIN ? f0 : fin(bestRaw), q = bestQ, guard = 0;
          while (out.length > LIMIT && guard++ < 4) { q = Math.max(QMIN, q - 0.01); out = q === QMIN ? f0 : fin(await raw(q)); }
          if (out.length > LIMIT) { out = f0; q = QMIN; }
          return { data: out, w: tw, h: th, q };
        }
      }
      s *= Math.min(0.92, Math.max(0.1, f0 ? Math.sqrt(LIMIT / f0.length) * 0.97 : 0.7));   // 体积大致与像素数成正比
    } finally { release(cv); }
  }
  return null;
}
async function paletteLadder(bmp, oneShot, st) {
  const W = bmp.width, H = bmp.height; let s = 1;
  for (let it = 0; it < 10; it++) {
    const tw = Math.max(1, Math.round(W * s)), th = Math.max(1, Math.round(H * s));
    if (tw < 16 || th < 16) break;
    st('量化调色板…');
    const cv = scaledCanvas(bmp, tw, th, false), px = ctx2d(cv).getImageData(0, 0, tw, th); release(cv);
    const r = ENGINE.pngQuantize(new Uint8Array(px.data.buffer), tw, th, 256);
    if (r.data.length <= LIMIT) return { data: r.data, w: tw, h: th };
    if (oneShot) return null;
    s *= Math.min(0.92, Math.max(0.1, Math.sqrt(LIMIT / r.data.length) * 0.97));
  }
  return null;
}

/* ---------- 结果对象 ---------- */
const EXT = { jpeg: 'jpg', png: 'png', webp: 'webp', avif: 'avif', bmp: 'bmp' };
const MIME = { jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const baseOf = (n) => n.replace(/\.[^.]+$/, '');
const sameExt = (file, kind) => ({ jpeg: /\.(jpe?g|jfif|jpe)$/i, png: /\.png$/i, webp: /\.webp$/i, avif: /\.avif$/i, bmp: /\.bmp$/i })[kind].test(file.name);
const keep = (file, note) => ({ status: 'done', data: null, mime: file.type, name: file.name, size: file.size, note });
function made(file, kind, data, outKind, note, extra) {
  const name = (outKind === kind && sameExt(file, kind)) ? file.name : baseOf(file.name) + '.' + EXT[outKind];
  return Object.assign({ status: 'done', data, mime: MIME[outKind], name, size: data.length, note }, extra);
}

/* ---------- 主流程 ---------- */
async function process(file, mode, onStage) {
  const st = (x) => { if (onStage) onStage(typeof x === 'string' ? { stage: x } : x); };
  const strong = mode === 'strong';
  let bmpCache = null;
  const getBmp = async () => bmpCache || (bmpCache = await createImageBitmap(file));
  try {
    st('读取文件…');
    const u8 = new Uint8Array(await file.arrayBuffer());
    const kind = ENGINE.sniff(u8.subarray(0, 32));
    if (!EXT[kind]) throw new Error(kind === 'heif' ? 'HEIC/HEIF 请先用 HEIC→JPG 工具转换' : kind === 'gif' ? '暂不支持 GIF（动图会丢失动画）' : '无法识别的图片格式');
    const thumbP = makeThumb(file).then((t) => { if (t) st({ thumb: t }); });

    /* 1) 无损 */
    st('无损优化…');
    let L;
    if (kind === 'jpeg') {
      const r = ENGINE.jpegOptimize(u8, strong ? LIMIT : 0);
      L = r.data ? { data: r.data, outKind: 'jpeg', note: '无损转码（' + r.note + '）：像素与元数据不变' } : { keep: r.reason };
    } else if (kind === 'png') {
      const r = ENGINE.pngOptimize(u8, strong ? LIMIT : 0);
      L = r.data ? { data: r.data, outKind: 'png', note: '无损重压缩' + (r.note ? '（' + r.note + '）' : '') + '：像素不变，保留色彩配置' } : { keep: r.reason };
    } else if (kind === 'bmp') {
      const bmp = await getBmp();
      if (strong && file.size > LIMIT * 1.5 && photoLike(bmp)) L = { keep: '无损无法达到目标，已跳过' };
      else {
        const c = mkCanvas(bmp.width, bmp.height), x = ctx2d(c); x.drawImage(bmp, 0, 0);
        const px = x.getImageData(0, 0, bmp.width, bmp.height); release(c);
        L = { data: ENGINE.pngFromRGBA(new Uint8Array(px.data.buffer), bmp.width, bmp.height).data, outKind: 'png', note: 'BMP → PNG 无损转换' };
      }
    } else L = { keep: '浏览器内无法无损再压缩此格式，保持原样' };

    let cur = L.data ? made(file, kind, L.data, L.outKind, L.note) : keep(file, L.keep);
    if (!strong) { await thumbP; return cur; }
    if (cur.size <= LIMIT) {
      cur.note = L.data ? cur.note + '，已达标' : '已小于 500 KB，保持原样';
      await thumbP; return cur;
    }

    /* 2) 有损阶段（强效模式） */
    const bmp = await getBmp();
    const alpha = kind === 'jpeg' ? false : alphaProbe(bmp);
    const webp = await canWebp();
    let r = null, outKind, how = '';
    if (kind === 'jpeg') { outKind = 'jpeg'; r = await ladder(bmp, 'image/jpeg', true, ENGINE.exifOf(u8), st); }
    else if (kind === 'webp' && webp) { outKind = 'webp'; r = await ladder(bmp, 'image/webp', !alpha, null, st); }
    else if (!alpha) {
      if (!photoLike(bmp)) { outKind = 'png'; r = await paletteLadder(bmp, true, st); how = '调色板量化 256 色'; }
      if (!r) { outKind = 'jpeg'; how = ''; r = await ladder(bmp, 'image/jpeg', true, null, st); }
    } else if (webp && photoLike(bmp)) { outKind = 'webp'; r = await ladder(bmp, 'image/webp', false, null, st); }
    else { outKind = 'png'; r = await paletteLadder(bmp, false, st); how = '调色板量化 256 色（保留透明）'; }
    if (!r) throw new Error('无法压缩到 500 KB 以内');

    const parts = [];
    if (outKind !== kind) parts.push(EXT[kind].toUpperCase() + ' → ' + EXT[outKind].toUpperCase());
    if (how) parts.push(how);
    if (r.q) parts.push('质量 ' + Math.round(r.q * 100) + '%');
    if (r.w !== bmp.width || r.h !== bmp.height) parts.push('尺寸 ' + bmp.width + '×' + bmp.height + ' → ' + r.w + '×' + r.h);
    const tail = kind === 'jpeg' ? '；EXIF 已保留，其余元数据与附加数据已移除，色彩转为 sRGB' : '；色彩转为 sRGB，元数据已移除';
    const out = made(file, kind, r.data, outKind, '有损压缩：' + parts.join('，') + tail, { w: r.w, h: r.h });
    await thumbP; return out;
  } finally { if (bmpCache && bmpCache.close) bmpCache.close(); }
}

async function caps() { return { webp: await canWebp(), offscreen: hasOff }; }

return { process, caps };
})();

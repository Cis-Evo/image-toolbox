// 内核回归测试：npm test（即 node --test）
// 用仓库自带的 jpeg-js / UPNG 做解码对拍：无损处理前后解码出的像素必须逐位相同。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const jpegjs = require('jpeg-js');

const R = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
// 与页面内联时完全相同的方式装配内核：prelude + pako + UPNG + engine.js
const E = new Function('var window=(typeof self!=="undefined")?self:globalThis;\n' +
  R('node_modules/pako/dist/pako.min.js') + '\n;\n' + R('node_modules/upng-js/UPNG.js') + '\n;\n' + R('src/engine.js') + '\n;return ENGINE;')();
const UPNG = globalThis.UPNG;

/* ---------- 样本生成（确定性伪随机，像照片：平滑渐变 + 噪点） ---------- */
function rng(seed) { let s = seed >>> 0; return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296); }
function photo(w, h, seed) {
  const r = rng(seed), d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4, g = (x / w) * 160 + (y / h) * 60;
    d[i] = g + r() * 24; d[i + 1] = 255 - g + Math.sin(x / 5) * 20 + r() * 24; d[i + 2] = 90 + Math.cos(y / 7) * 40 + r() * 24; d[i + 3] = 255;
  }
  return d;
}
const jpg = (w, h, q, seed = 1) => new Uint8Array(jpegjs.encode({ data: photo(w, h, seed), width: w, height: h }, q).data);
const dec = (u8) => { const o = jpegjs.decode(u8, { useTArray: true }); return { w: o.width, h: o.height, data: o.data }; };
const png = (rgba, w, h) => new Uint8Array(UPNG.encode([rgba.buffer.slice(rgba.byteOffset, rgba.byteOffset + rgba.byteLength)], w, h, 0, undefined, true));   // 第 6 参数：禁止 UPNG 自动转调色板，让内核自己做降色
const pngPix = (u8) => { const im = UPNG.decode(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)); return { w: im.width, h: im.height, ct: im.ctype, data: new Uint8Array(UPNG.toRGBA8(im)[0]) }; };
const rawPix = (u8) => { const im = UPNG.decode(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength)); return { ct: im.ctype, depth: im.depth, data: new Uint8Array(im.data) }; };   // 未经颜色转换的原始扫描行
const FXDIR = path.join(__dirname, 'fixtures');            // 由 test/make-fixtures.py 生成，不提交；缺失时相关用例跳过
const fx = (k) => { const f = path.join(FXDIR, k + '.bin'); return fs.existsSync(f) ? new Uint8Array(fs.readFileSync(f)) : null; };
const NOFX = '缺少结构样本，请先运行 python3 test/make-fixtures.py（需要 Pillow 与 jpegtran）';
const eqBytes = (a, b) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const ihdr = (u8) => ({ depth: u8[24], ct: u8[25], il: u8[28] });
function addChunk(u8, type, data) {            // 在 IEND 之前插入一个辅助块
  const end = u8.length - 12, mk = Buffer.alloc(12 + data.length);
  mk.writeUInt32BE(data.length, 0); mk.write(type, 4, 'latin1'); Buffer.from(data).copy(mk, 8);
  let c = 0xFFFFFFFF; for (let i = 4; i < 8 + data.length; i++) { c ^= mk[i]; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; }
  mk.writeUInt32BE((c ^ 0xFFFFFFFF) >>> 0, 8 + data.length);
  return new Uint8Array(Buffer.concat([Buffer.from(u8.subarray(0, end)), mk, Buffer.from(u8.subarray(end))]));
}

/* ---------- JPEG ---------- */
test('JPEG：无损转码后像素逐位相同，且更小（含奇数尺寸、极小尺寸）', () => {
  for (const [w, h, q] of [[200, 150, 80], [61, 37, 95], [33, 17, 60], [8, 8, 90], [1, 1, 90]]) {
    const src = jpg(w, h, q), r = E.jpegOptimize(src);
    if (!r.data) { assert.match(r.reason, /已是最优/); continue; }
    assert.ok(r.data.length < src.length, `${w}x${h} 应变小`);
    const a = dec(src), b = dec(r.data);
    assert.equal(b.w, a.w); assert.equal(b.h, a.h);
    assert.ok(eqBytes(a.data, b.data), `${w}x${h}@${q} 像素必须一致`);
  }
});
test('JPEG：典型样本确实走了渐进式并省下体积', () => {
  const src = jpg(320, 240, 85), r = E.jpegOptimize(src);
  assert.ok(r.data && r.data.length < src.length * 0.97);
  assert.equal(r.note, '渐进式');
  assert.ok(r.data.includes(0xC2), '应含 SOF2');
});
test('JPEG：平滑图（高频全零，产生长 EOB 游程）渐进式重编码后像素相同', () => {
  const w = 256, h = 192, d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = x * 255 / w; d[i + 1] = y * 255 / h; d[i + 2] = 128; d[i + 3] = 255; }
  let progressiveSeen = 0;
  for (const q of [20, 40, 60, 75]) {            // 文件极小时重建哈夫曼表的开销可能反超收益，此时工具应判定“已是最优”
    const src = new Uint8Array(jpegjs.encode({ data: d, width: w, height: h }, q).data), r = E.jpegOptimize(src);
    if (!r.data) { assert.match(r.reason, /已是最优/); continue; }
    if (r.note === '渐进式') progressiveSeen++;
    assert.ok(eqBytes(dec(src).data, dec(r.data).data), 'q' + q + ' 像素必须一致');
  }
  assert.ok(progressiveSeen >= 1, '至少一档应走渐进式');
});
test('JPEG：零块与非零块交错（EOB 游程长短不一）渐进式重编码后像素相同', () => {
  const w = 256, h = 192, d = new Uint8Array(w * h * 4), r = rng(21);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = x * 255 / w; d[i + 1] = y * 255 / h; d[i + 2] = 128; d[i + 3] = 255; }
  for (let k = 0; k < 40; k++) {                 // 随机撒一些带纹理的小块，把长游程切成长短不一的段
    const px = (r() * (w - 16)) | 0, py = (r() * (h - 16)) | 0;
    for (let y = 0; y < 14; y++) for (let x = 0; x < 14; x++) { const i = ((py + y) * w + px + x) * 4; d[i] = r() * 255; d[i + 1] = r() * 255; d[i + 2] = r() * 255; }
  }
  let seen = 0;
  for (const q of [50, 80]) {
    const src = new Uint8Array(jpegjs.encode({ data: d, width: w, height: h }, q).data), o = E.jpegOptimize(src);
    assert.ok(o.data, 'q' + q); if (o.note === '渐进式') seen++;
    assert.ok(eqBytes(dec(src).data, dec(o.data).data), 'q' + q + ' 像素必须一致');
  }
  assert.ok(seen >= 1);
});
test('JPEG 结构样本：重启间隔 / 灰度 / 4:2:2 / 4:4:4 奇数尺寸 / 非交错多扫描，像素逐位相同', (t) => {
  let n = 0;
  for (const k of ['jpeg_restart_420', 'jpeg_gray', 'jpeg_422', 'jpeg_444_odd', 'jpeg_multiscan']) {
    const src = fx(k); if (!src) continue; n++;
    const r = E.jpegOptimize(src);
    assert.ok(r.data, k + ' 应有收益（' + (r.reason || '') + '）');
    const a = dec(src), b = dec(r.data);
    assert.equal(b.w, a.w); assert.equal(b.h, a.h);
    assert.ok(eqBytes(a.data, b.data), k + ' 像素必须一致');
    if (k === 'jpeg_multiscan') assert.equal(r.note, '基线优化', '非交错多扫描不走渐进式');
  }
  if (!n) t.skip(NOFX);
});
test('JPEG：重启间隔 + 基线输出时，RST 标记序号正确（含 D7→D0 回绕）且像素相同', (t) => {
  let checked = 0;
  for (let i = 0; i < 4; i++) {
    const src = fx('jpeg_restart_tiny_' + i); if (!src) continue;
    const r = E.jpegOptimize(src);
    if (!r.data || r.note !== '基线优化') continue;          // 渐进式输出不带重启标记，这个变体测不到 RST 写入路径
    const nums = []; for (let k = 0; k < r.data.length - 1; k++) if (r.data[k] === 0xFF && r.data[k + 1] >= 0xD0 && r.data[k + 1] <= 0xD7) nums.push(r.data[k + 1] - 0xD0);
    assert.ok(nums.length > 0, '输入有重启间隔，基线输出应保留');
    assert.deepEqual(nums, nums.map((_, j) => j % 8), 'RST 序号必须依次为 0..7 循环');
    assert.ok(eqBytes(dec(src).data, dec(r.data).data));
    checked++;
  }
  if (!checked) t.skip(NOFX + '（或本机 Pillow 编出的样本都走了渐进式）');
});
test('JPEG：渐进式、截断、带尾部附加数据的输入原样放弃，不抛异常', () => {
  const big = jpg(320, 240, 85), prog = E.jpegOptimize(big).data;
  assert.ok(prog && Buffer.from(prog).includes(Buffer.from([0xFF, 0xC2])), '前提：这个输出应是渐进式');
  assert.match(E.jpegOptimize(prog).reason, /渐进式/);
  const src = jpg(120, 90, 85);
  assert.ok(E.jpegOptimize(src.subarray(0, src.length >> 1)).data === null);
  const trailer = new Uint8Array(src.length + 50); trailer.set(src); trailer.fill(0x41, src.length);
  assert.match(E.jpegOptimize(trailer).reason, /附加数据/);
  assert.ok(E.jpegOptimize(new Uint8Array([1, 2, 3, 4, 5])).data === null);
});
test('JPEG：APPn 段（EXIF）字节级保留', () => {
  const src = jpg(100, 80, 85), exif = Uint8Array.from([0xFF, 0xE1, 0, 12, 0x45, 0x78, 0x69, 0x66, 0, 0, 0x4D, 0x4D, 0, 0]);
  const withExif = new Uint8Array(src.length + exif.length); withExif.set(src.subarray(0, 2)); withExif.set(exif, 2); withExif.set(src.subarray(2), 2 + exif.length);
  const r = E.jpegOptimize(withExif);
  assert.ok(r.data && Buffer.from(r.data).includes(Buffer.from(exif)), 'EXIF 段应原样出现在输出里');
  assert.ok(eqBytes(dec(withExif).data, dec(r.data).data));
});
test('JPEG：强效模式下文件远超上限时提前放弃无损尝试', () => {
  const src = jpg(200, 150, 90);
  assert.match(E.jpegOptimize(src, Math.floor(src.length / 2)).reason, /已跳过/);
  assert.ok(E.jpegOptimize(src, src.length * 2).data);
});
test('EXIF：方向复位为 1，其余字节不动', () => {
  const t = [0x49, 0x49, 0x2A, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0];   // 小端，IFD0 含方向=6
  const body = [0x45, 0x78, 0x69, 0x66, 0, 0, ...t], len = body.length + 2;
  const seg = Uint8Array.from([0xFF, 0xD8, 0xFF, 0xE1, len >> 8, len & 255, ...body, 0xFF, 0xD9]);
  const out = E.exifOf(seg);
  assert.equal(out[6 + 8 + 2 + 8], 1);
  assert.equal(E.exifOf(jpg(16, 16, 80)), null);
});
test('jpegFinish：补回 EXIF 后仍是合法 JPEG 且像素不变', () => {
  const src = jpg(80, 60, 85), exif = Uint8Array.from([0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 0x2A, 0, 8, 0, 0, 0, 0, 0]);
  const o = E.jpegFinish(src, exif).data;
  assert.ok(Buffer.from(o).includes(Buffer.from('Exif')));
  assert.ok(eqBytes(dec(src).data, dec(o).data));
});

/* ---------- PNG ---------- */
test('PNG：无损重压缩后像素相同（真彩带噪点）', () => {
  const rgba = photo(90, 70, 3), src = png(rgba, 90, 70), r = E.pngOptimize(src);
  if (r.data) assert.ok(r.data.length < src.length); else assert.match(r.reason, /最优/);
  const a = pngPix(src), b = pngPix(r.data || src);
  assert.ok(eqBytes(a.data, b.data));
});
test('PNG：少色图转调色板并压到低位深，像素不变', () => {
  const w = 64, h = 48, d = new Uint8Array(w * h * 4);
  const pal = [[255, 255, 255], [0, 0, 0], [200, 30, 30], [30, 200, 30], [30, 30, 200]];
  for (let i = 0; i < w * h; i++) { const c = pal[((i % w) >> 3) % 5]; d.set([c[0], c[1], c[2], 255], i * 4); }
  const src = png(d, w, h), r = E.pngOptimize(src);
  assert.ok(r.data, '应有收益');
  const hd = ihdr(r.data); assert.equal(hd.ct, 3); assert.ok(hd.depth <= 4, '5 色应压到 4 位及以下');
  assert.ok(eqBytes(pngPix(src).data, pngPix(r.data).data));
});
test('PNG：带半透明的少色图保留透明（tRNS）', () => {
  const w = 40, h = 30, d = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) d.set([i % 3 * 100, 50, 200, i % 2 ? 255 : 128], i * 4);
  const src = png(d, w, h), r = E.pngOptimize(src);
  assert.ok(eqBytes(pngPix(src).data, pngPix(r.data || src).data));
});
test('PNG：全不透明的 RGBA 去掉 Alpha；辅助块原样保留', () => {
  const rgba = photo(60, 50, 5), src = addChunk(png(rgba, 60, 50), 'tEXt', Buffer.from('Title\0hello', 'latin1'));
  const r = E.pngOptimize(src);
  assert.ok(r.data); assert.equal(ihdr(r.data).ct, 2);
  assert.ok(Buffer.from(r.data).includes(Buffer.from('Title\0hello', 'latin1')), 'tEXt 应保留');
  assert.ok(eqBytes(pngPix(src).data, pngPix(r.data).data));
});
test('PNG：平滑图让 Paeth 等预测滤波器被选中，仍无损', () => {
  const w = 120, h = 90, d = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = (y * w + x) * 4; d[i] = x * 2; d[i + 1] = y * 2 + (x >> 3); d[i + 2] = (x + y) & 255; d[i + 3] = 255; }
  const src = png(d, w, h), r = E.pngOptimize(src);
  assert.ok(r.data && r.data.length < src.length);
  assert.ok(eqBytes(pngPix(src).data, pngPix(r.data).data));
});
test('PNG：各位深的调色板转换（含奇数宽度的行尾补位），像素不变', () => {
  for (const [colors, expectDepth] of [[2, 1], [4, 2], [16, 4], [200, 8]]) {
    for (const w of [37, 64, 5]) {
      const h = 19, r = rng(colors * 100 + w), pal = Array.from({ length: colors }, () => [r() * 255 | 0, r() * 255 | 0, r() * 255 | 0, r() < 0.2 ? (r() * 255 | 0) : 255]);
      const d = new Uint8Array(w * h * 4);
      for (let i = 0; i < w * h; i++) d.set(pal[(r() * colors) | 0], i * 4);
      const src = png(d, w, h), o = E.pngOptimize(src);
      if (!o.data) continue;                       // 极小图可能不划算
      const hd = ihdr(o.data);
      if (hd.ct === 3) assert.ok(hd.depth <= expectDepth, `${colors}色 w${w} 位深应 ≤ ${expectDepth}，实际 ${hd.depth}`);
      assert.ok(eqBytes(pngPix(src).data, pngPix(o.data).data), `${colors}色 w${w} 像素必须一致`);
    }
  }
});
test('PNG 结构样本：16 位灰度 / 1 位 / 灰度+Alpha / 4 位调色板，颜色类型与位深不变、像素相同', (t) => {
  let n = 0;
  for (const k of ['png_gray16', 'png_1bit', 'png_graya', 'png_pal4']) {
    const src = fx(k); if (!src) continue; n++;
    const o = E.pngOptimize(src), out = o.data || src;
    assert.equal(ihdr(out).ct, ihdr(src).ct, k + ' 颜色类型不应变'); assert.equal(ihdr(out).depth, ihdr(src).depth, k + ' 位深不应变');
    assert.ok(eqBytes(pngPix(src).data, pngPix(out).data), k + ' 像素必须一致');
    if (k === 'png_gray16') assert.ok(eqBytes(rawPix(src).data, rawPix(out).data), '16 位的低字节也必须一致（RGBA8 会丢掉它）');
  }
  if (!n) t.skip(NOFX);
});
test('PNG：截断、隔行、非 PNG 输入原样放弃，不抛异常', () => {
  const src = png(photo(50, 40, 7), 50, 40);
  assert.ok(E.pngOptimize(src.subarray(0, src.length >> 1)).data === null);
  const il = src.slice(); il[28] = 1;
  assert.match(E.pngOptimize(il).reason, /隔行/);
  assert.ok(E.pngOptimize(new Uint8Array([1, 2, 3])).data === null);
});
test('PNG：强效模式下无降色可能且远超上限时提前放弃', () => {
  const src = png(photo(120, 100, 9), 120, 100);
  assert.match(E.pngOptimize(src, Math.floor(src.length / 3)).reason, /已跳过/);
});
test('pngFromRGBA：往返无损（不透明与带透明两种）', () => {
  for (const alpha of [false, true]) {
    const d = photo(37, 23, 11); if (alpha) for (let i = 3; i < d.length; i += 4) d[i] = i % 8 ? 255 : 40;
    const o = E.pngFromRGBA(d.slice(), 37, 23).data, p = pngPix(o);
    assert.equal(p.w, 37); assert.equal(p.h, 23); assert.ok(eqBytes(p.data, d));
  }
});
test('pngQuantize：输出合法 PNG，且不超过 256 色', () => {
  const o = E.pngQuantize(photo(80, 60, 13), 80, 60, 256).data, p = pngPix(o);
  assert.equal(p.w, 80); assert.equal(p.h, 60);
  const colors = new Set(); for (let i = 0; i < p.data.length; i += 4) colors.add((p.data[i] << 24 | p.data[i + 1] << 16 | p.data[i + 2] << 8 | p.data[i + 3]) >>> 0);
  assert.ok(colors.size <= 256);
});

/* ---------- 嗅探 ---------- */
test('sniff：按内容而不是扩展名识别', () => {
  assert.equal(E.sniff(jpg(8, 8, 80)), 'jpeg');
  assert.equal(E.sniff(png(photo(4, 4, 1), 4, 4)), 'png');
  assert.equal(E.sniff(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), 'webp');
  assert.equal(E.sniff(Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])), 'heif');
  assert.equal(E.sniff(Uint8Array.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66])), 'avif');
  assert.equal(E.sniff(new Uint8Array(16)), 'unknown');
});

/* engine.js — 无 DOM 的编解码内核，运行环境需提供 pako 与 UPNG。
   对“不支持 / 无收益”的输入不抛异常，返回 { data:null, reason }；成功时返回 { data:Uint8Array }。 */
const ENGINE = (function () {
'use strict';

const no = (reason) => ({ data: null, reason });
const u16 = (a, o) => (a[o] << 8) | a[o + 1];
const u32 = (a, o) => ((a[o] << 24) >>> 0) + (a[o + 1] << 16) + (a[o + 2] << 8) + a[o + 3];

/* ---------- 格式嗅探：别只信扩展名 ---------- */
function sniff(u8) {
  const at = (i, s) => { for (let k = 0; k < s.length; k++) if (u8[i + k] !== s.charCodeAt(k)) return false; return true; };
  if (u8[0] === 0xFF && u8[1] === 0xD8 && u8[2] === 0xFF) return 'jpeg';
  if (u8[0] === 0x89 && at(1, 'PNG')) return 'png';
  if (at(0, 'RIFF') && at(8, 'WEBP')) return 'webp';
  if (at(0, 'GIF8')) return 'gif';
  if (at(0, 'BM')) return 'bmp';
  if (at(4, 'ftyp')) return (at(8, 'avif') || at(8, 'avis')) ? 'avif' : 'heif';
  return 'unknown';
}

/* 可增长的字节缓冲 */
function Writer(cap) { this.a = new Uint8Array(cap || 65536); this.n = 0; }
Writer.prototype.ensure = function (k) {
  if (this.n + k <= this.a.length) return;
  let c = this.a.length * 2; while (c < this.n + k) c *= 2;
  const b = new Uint8Array(c); b.set(this.a.subarray(0, this.n)); this.a = b;
};
Writer.prototype.byte = function (v) { if (this.n === this.a.length) this.ensure(1); this.a[this.n++] = v; };
Writer.prototype.bytes = function (s) { this.ensure(s.length); this.a.set(s, this.n); this.n += s.length; };
Writer.prototype.done = function () { return this.a.slice(0, this.n); };

/* =====================================================================
   JPEG 无损转码：解出哈夫曼符号流 → 按真实频率重建最优哈夫曼表 → 原样重写。
   符号序列（含 DC 差分、游程、附加位）一字不改，所以解码出的像素逐位相同；
   同时保留所有 APPn（EXIF / ICC / XMP）、COM、DQT、DRI 与重启标记。
   只处理 8 位顺序式（SOF0/SOF1）哈夫曼 JPEG；其余情况返回 no()，由调用方保持原文件。
   ===================================================================== */
function buildDecoder(counts, vals) {
  const lut = new Int32Array(512);                 // 9 位前瞻：(码长<<8)|符号
  const maxcode = new Int32Array(18).fill(-1), valptr = new Int32Array(17), mincode = new Int32Array(17);
  let code = 0, k = 0;
  for (let l = 1; l <= 16; l++) {
    valptr[l] = k; mincode[l] = code;
    const cnt = counts[l - 1];
    for (let i = 0; i < cnt; i++) {
      if (l <= 9) { const base = code << (9 - l), n = 1 << (9 - l); for (let j = 0; j < n; j++) lut[base + j] = (l << 8) | vals[k]; }
      code++; k++;
    }
    if (code > (1 << l)) throw new Error('哈夫曼表非法');
    maxcode[l] = cnt ? code - 1 : -1;
    code <<= 1;
  }
  return { lut, maxcode, valptr, mincode, vals };
}

/* libjpeg jchuff.c 的 jpeg_gen_optimal_table：Annex K.2，码长限制 16，保留一个全 1 码 */
function buildOptimal(freqIn) {
  const freq = new Float64Array(257); for (let i = 0; i < 256; i++) freq[i] = freqIn[i];
  freq[256] = 1;
  const codesize = new Int32Array(257), others = new Int32Array(257).fill(-1);
  let nz = 0; for (let i = 0; i <= 256; i++) if (freq[i] > 0) nz++;
  while (nz > 1) {
    let c1 = -1, v = 1e18;
    for (let i = 0; i <= 256; i++) if (freq[i] > 0 && freq[i] <= v) { v = freq[i]; c1 = i; }
    let c2 = -1; v = 1e18;
    for (let i = 0; i <= 256; i++) if (freq[i] > 0 && freq[i] <= v && i !== c1) { v = freq[i]; c2 = i; }
    freq[c1] += freq[c2]; freq[c2] = 0; nz--;
    codesize[c1]++; while (others[c1] >= 0) { c1 = others[c1]; codesize[c1]++; }
    others[c1] = c2;
    codesize[c2]++; while (others[c2] >= 0) { c2 = others[c2]; codesize[c2]++; }
  }
  const bits = new Int32Array(33);
  for (let i = 0; i <= 256; i++) if (codesize[i] > 0) bits[codesize[i]]++;
  for (let i = 32; i > 16; i--) {
    while (bits[i] > 0) {
      let j = i - 2; while (bits[j] === 0) j--;
      bits[i] -= 2; bits[i - 1]++; bits[j + 1] += 2; bits[j]--;
    }
  }
  let i = 16; while (bits[i] === 0) i--; bits[i]--;     // 去掉保留符号占的那个码
  const vals = []; for (let l = 1; l <= 32; l++) for (let s = 0; s < 256; s++) if (codesize[s] === l) vals.push(s);
  const counts = new Uint8Array(16); for (let l = 1; l <= 16; l++) counts[l - 1] = bits[l];
  const code = new Uint16Array(256), size = new Uint8Array(256);
  let c = 0, k = 0;
  for (let l = 1; l <= 16; l++) { for (let n = 0; n < counts[l - 1]; n++) { code[vals[k]] = c; size[vals[k]] = l; c++; k++; } c <<= 1; }
  return { counts, vals: Uint8Array.from(vals), code, size };
}


/* 把一个扫描的符号流按各表的真实频率重建最优哈夫曼表，写出 DHT + SOS 头 + 熵编码数据 */
function emitScan(out, toks, nt, freq, used, sosBytes) {
  const tbl = {}; let dlen = 2;
  for (const idx of used) {
    let any = false; for (let i = 0; i < 256; i++) if (freq[idx][i] > 0) { any = true; break; }
    if (!any) freq[idx][0] = 1;                   // 被引用但没出现过：给一个占位符号，保证表合法
    tbl[idx] = buildOptimal(freq[idx]); dlen += 17 + tbl[idx].vals.length;
  }
  out.byte(0xFF); out.byte(0xC4); out.byte(dlen >> 8); out.byte(dlen & 255);
  for (const idx of used) { out.byte(((idx >> 2) << 4) | (idx & 3)); out.bytes(tbl[idx].counts); out.bytes(tbl[idx].vals); }
  out.bytes(sosBytes);
  let bacc = 0, bcnt = 0, rn = 0;
  const put = (code, l) => {
    bacc = (bacc << l) | code; bcnt += l;
    while (bcnt >= 8) { const b = (bacc >>> (bcnt - 8)) & 255; out.byte(b); if (b === 0xFF) out.byte(0); bcnt -= 8; }
    bacc &= (1 << bcnt) - 1;
  };
  const flush = () => { if (bcnt > 0) put((1 << (8 - bcnt)) - 1, 8 - bcnt); };
  for (let i = 0; i < nt; i++) {
    const t = toks[i];
    if (t === 0xFFFFFFFF) { flush(); out.byte(0xFF); out.byte(0xD0 + (rn++ & 7)); continue; }
    const T = tbl[t >>> 29], sy = (t >>> 21) & 255, nb = (t >>> 16) & 31;
    put(T.code[sy], T.size[sy]); if (nb) put(t & 0xFFFF, nb);
  }
  flush();
}

/* 渐进式（仅谱段选择，不做逐级逼近）：DC 一遍，亮度 AC 1-5 / 6-63，其余分量 AC 1-63。
   仅当输入只有一个“包含全部分量”的扫描时才尝试；还原系数 → 按谱段重新编码（含 EOB 游程）。
   与 jpegtran 一样，非交错 AC 扫描只覆盖分量的真实块，不含 MCU 补齐出的边缘块。 */
function progressive(src, frame, first, toks, nt, segs) {
  const nc = frame.comps.length;
  if (first.ns !== nc) return null;
  const mcux = Math.ceil(frame.X / (8 * frame.Hm)), mcuy = Math.ceil(frame.Y / (8 * frame.Vm));
  const geo = frame.comps.map((c) => {
    const bw = Math.ceil(Math.ceil(frame.X * c.h / frame.Hm) / 8), bh = Math.ceil(Math.ceil(frame.Y * c.v / frame.Vm) / 8);
    const pbw = nc > 1 ? mcux * c.h : bw, pbh = nc > 1 ? mcuy * c.v : bh;
    return { bw, bh, pbw, pbh, co: new Int16Array(pbw * pbh * 64) };
  });
  const ext = (v, s) => s === 0 ? 0 : (v < (1 << (s - 1)) ? v - (1 << s) + 1 : v);
  /* 1) 由符号流还原系数（zig-zag 序，无需 IDCT） */
  let ti = 0; const pred = new Int32Array(nc);
  const readBlock = (g, ci, col, row) => {
    let t = toks[ti++];
    pred[ci] += ext(t & 0xFFFF, (t >>> 21) & 255);
    if (pred[ci] > 32000 || pred[ci] < -32000) throw new Error('DC 越界');
    const base = (row * g.pbw + col) * 64; g.co[base] = pred[ci];
    let k = 1;
    while (k < 64) {
      t = toks[ti++]; const rs = (t >>> 21) & 255, r = rs >> 4, sz = rs & 15;
      if (sz === 0) { if (r === 15) { k += 16; continue; } break; }
      k += r; g.co[base + k] = ext(t & 0xFFFF, sz); k++;
    }
  };
  const walk = (fn, restarts) => {                 // 与解码时同一套 MCU 遍历
    for (let mcu = 0; mcu < first.total; mcu++) {
      if (restarts && first.ri && mcu > 0 && mcu % first.ri === 0) { ti++; pred.fill(0); }
      if (nc > 1) {
        const mx = mcu % mcux, my = (mcu / mcux) | 0;
        for (const s of first.sc) {
          const ci = frame.comps.indexOf(s.c), c = s.c;
          for (let b = 0; b < c.h * c.v; b++) fn(ci, mx * c.h + (b % c.h), my * c.v + ((b / c.h) | 0));
        }
      } else fn(0, mcu % geo[0].bw, (mcu / geo[0].bw) | 0);
    }
  };
  walk((ci, col, row) => readBlock(geo[ci], ci, col, row), true);

  /* 2) 生成各扫描的符号流 */
  const mk = (idx, sym, nb, v) => ((idx << 29) | (sym << 21) | (nb << 16) | v) >>> 0;
  const newBuf = () => { const B = { t: new Uint32Array(1 << 16), n: 0, fr: [] }; for (let i = 0; i < 8; i++) B.fr.push(new Float64Array(256)); B.push = (idx, sym, nb, v) => { if (B.n === B.t.length) { const x = new Uint32Array(B.n * 2); x.set(B.t); B.t = x; } B.t[B.n++] = mk(idx, sym, nb, v); B.fr[idx][sym]++; }; return B; };
  const bitlen = (a) => { let n = 0; while ((a >> n) > 0) n++; return n; };
  const out = new Writer(src.length);
  out.byte(0xFF); out.byte(0xD8);
  for (const sg of segs) {
    if (sg.post) continue;
    if (sg.m === 0xDD) continue;                   // 渐进式输出不使用重启间隔
    const b = src.slice(sg.s, sg.e); if (sg.m === 0xC0 || sg.m === 0xC1) b[1] = 0xC2;
    out.bytes(b);
  }
  const sos = (cs, ss, se) => {
    const h = [0xFF, 0xDA, 0, 6 + 2 * cs.length, cs.length];
    h[2] = (6 + 2 * cs.length) >> 8;
    for (const x of cs) h.push(x[0], x[1]);
    h.push(ss, se, 0); return Uint8Array.from(h);
  };
  // DC 扫描
  { const B = newBuf(); pred.fill(0);
    walk((ci, col, row) => {
      const v = geo[ci].co[(row * geo[ci].pbw + col) * 64], d = v - pred[ci]; pred[ci] = v;
      const nb = bitlen(Math.abs(d)), idx = ci === 0 ? 0 : 1;
      B.push(idx, nb, nb, d < 0 ? ((d - 1) & ((1 << nb) - 1)) : d);
    }, false);
    const used = []; const cs = frame.comps.map((c, ci) => { const idx = ci === 0 ? 0 : 1; if (used.indexOf(idx) < 0) used.push(idx); return [c.id, idx << 4]; });
    emitScan(out, B.t, B.n, B.fr, used, sos(cs, 0, 0)); }
  // AC 扫描
  const acScan = (ci, ss, se) => {
    const g = geo[ci], idx = 4 + (ci === 0 ? 0 : 1), B = newBuf(); let eob = 0;
    const flushEob = () => { if (eob > 0) { let nb = 0, t = eob; while (t >>= 1) nb++; B.push(idx, nb << 4, nb, eob & ((1 << nb) - 1)); eob = 0; } };
    for (let row = 0; row < g.bh; row++) for (let col = 0; col < g.bw; col++) {
      const base = (row * g.pbw + col) * 64; let r = 0;
      for (let k = ss; k <= se; k++) {
        const v = g.co[base + k];
        if (v === 0) { r++; continue; }
        flushEob();
        while (r > 15) { B.push(idx, 0xF0, 0, 0); r -= 16; }
        const nb = bitlen(Math.abs(v));
        B.push(idx, (r << 4) | nb, nb, v < 0 ? ((v - 1) & ((1 << nb) - 1)) : v); r = 0;
      }
      if (r > 0) { eob++; if (eob === 0x7FFF) flushEob(); }
    }
    flushEob();
    emitScan(out, B.t, B.n, B.fr, [idx], sos([[frame.comps[ci].id, idx - 4]], ss, se));
  };
  acScan(0, 1, 5);
  for (let ci = nc - 1; ci >= 1; ci--) acScan(ci, 1, 63);
  acScan(0, 6, 63);
  for (const sg of segs) if (sg.post && sg.m !== 0xDD) out.bytes(src.subarray(sg.s, sg.e));
  out.byte(0xFF); out.byte(0xD9);
  return out.done();
}

/* target（可选）：强效模式的体积上限。无损转码最多省约 10%，文件远超上限时试了也到不了，直接放弃以省时间 */
function jpegOptimize(src, target) {
  const n = src.length;
  if (n < 4 || src[0] !== 0xFF || src[1] !== 0xD8) return no('不是有效的 JPEG');
  if (target && n > target * 1.25) return no('无损无法达到目标，已跳过');
  try { return jpegOptimizeInner(src, n); }
  catch (e) { return no('无法解析此 JPEG（' + (e && e.message || e) + '），保持原样'); }
}

function jpegOptimizeInner(src, n) {
  const out = new Writer(n + 4096);
  out.byte(0xFF); out.byte(0xD8);
  let p = 2, frame = null, ri = 0, scans = 0, eoi = -1, first = null;
  const segs = [];                                  // 被原样复制的段（SOF/DQT/APPn/COM/DRI…），供渐进式重建头部
  const dht = {};                                   // class*4+id → 解码表
  let toks = new Uint32Array(1 << 20), nt = 0;
  const push = (v) => { if (nt === toks.length) { const t = new Uint32Array(nt * 2); t.set(toks); toks = t; } toks[nt++] = v; };
  const freq = []; for (let i = 0; i < 8; i++) freq.push(new Float64Array(256));

  for (;;) {
    if (p >= n) throw new Error('缺少 EOI，文件被截断');
    if (src[p] !== 0xFF) throw new Error('段结构异常');
    while (p < n && src[p] === 0xFF) p++;
    if (p >= n) throw new Error('文件被截断');
    const m = src[p++], mpos = p - 2;
    if (m === 0xD9) { eoi = p; break; }
    if (m === 0x00 || m === 0x01 || (m >= 0xD0 && m <= 0xD8)) throw new Error('段结构异常');
    if (p + 2 > n) throw new Error('文件被截断');
    const len = u16(src, p), body = p + 2, end = p + len;
    if (len < 2 || end > n) throw new Error('段长度异常');

    if (m === 0xC0 || m === 0xC1) {
      if (frame) throw new Error('多个帧');
      if (src[body] !== 8) return no('非 8 位 JPEG，保持原样');
      const Y = u16(src, body + 1), X = u16(src, body + 3), nc = src[body + 5];
      if (!X || !Y) throw new Error('尺寸为 0');
      if (nc < 1 || nc > 4 || len < 8 + 3 * nc) throw new Error('分量数异常');
      const comps = []; let Hm = 1, Vm = 1;
      for (let i = 0; i < nc; i++) {
        const o = body + 6 + 3 * i, h = src[o + 1] >> 4, v = src[o + 1] & 15;
        if (!h || !v || h > 4 || v > 4) throw new Error('采样因子异常');
        comps.push({ id: src[o], h, v }); if (h > Hm) Hm = h; if (v > Vm) Vm = v;
      }
      frame = { X, Y, comps, Hm, Vm };
      out.bytes(src.subarray(mpos, end)); segs.push({ m, s: mpos, e: end, post: scans > 0 });
    } else if (m === 0xC2) { return no('渐进式 JPEG 暂不支持无损优化，保持原样');
    } else if (m === 0xCC || (m >= 0xC9 && m <= 0xCF)) { return no('算术编码 JPEG 暂不支持，保持原样');
    } else if (m === 0xC3 || (m >= 0xC5 && m <= 0xC7)) { return no('此 JPEG 子格式暂不支持，保持原样');
    } else if (m === 0xC4) {
      let q = body;
      while (q < end) {
        const tc = src[q] >> 4, th = src[q] & 15; q++;
        if (tc > 1 || th > 3 || q + 16 > end) throw new Error('DHT 异常');
        const counts = src.subarray(q, q + 16); q += 16;
        let tot = 0; for (let i = 0; i < 16; i++) tot += counts[i];
        if (tot > 256 || q + tot > end) throw new Error('DHT 异常');
        dht[tc * 4 + th] = buildDecoder(counts, src.subarray(q, q + tot)); q += tot;
      }
      /* 原 DHT 不复制，下面每个扫描前会写入重建的表 */
    } else if (m === 0xDD) {
      ri = u16(src, body); out.bytes(src.subarray(mpos, end)); segs.push({ m, s: mpos, e: end, post: scans > 0 });
    } else if (m === 0xDA) {
      if (!frame) throw new Error('SOS 出现在 SOF 之前');
      const ns = src[body];
      if (ns < 1 || ns > 4 || len !== 6 + 2 * ns) throw new Error('SOS 头异常');
      const sc = [];
      for (let i = 0; i < ns; i++) {
        const id = src[body + 1 + 2 * i], tt = src[body + 2 + 2 * i];
        const ci = frame.comps.findIndex(c => c.id === id);
        if (ci < 0) throw new Error('扫描引用了不存在的分量');
        const td = tt >> 4, ta = tt & 15;
        if (td > 3 || ta > 3) throw new Error('表号异常');
        if (!dht[td] || !dht[4 + ta]) throw new Error('缺少哈夫曼表');
        sc.push({ c: frame.comps[ci], dcI: td, acI: 4 + ta });
      }
      const ss = src[body + 1 + 2 * ns], se = src[body + 2 + 2 * ns], ahal = src[body + 3 + 2 * ns];
      if (ss !== 0 || se !== 63 || ahal !== 0) return no('渐进式 JPEG 暂不支持无损优化，保持原样');

      /* ---- 熵编码段：解成符号流 ---- */
      let total, perMcu;
      if (ns > 1) {
        total = Math.ceil(frame.X / (8 * frame.Hm)) * Math.ceil(frame.Y / (8 * frame.Vm));
        perMcu = sc.map(s => s.c.h * s.c.v);
      } else {
        const c = sc[0].c;
        total = Math.ceil(Math.ceil(frame.X * c.h / frame.Hm) / 8) * Math.ceil(Math.ceil(frame.Y * c.v / frame.Vm) / 8);
        perMcu = [1];
      }
      let acc = 0, cnt = 0, zeros = 0, hit = false, rst = 0;
      let q = end;
      const fill = () => {
        while (cnt <= 24) {
          let b = 0;
          if (!hit) {
            if (q >= n) hit = true;
            else {
              b = src[q];
              if (b === 0xFF) { if (src[q + 1] === 0x00) q += 2; else { hit = true; b = 0; } } else q++;
            }
          }
          if (hit) zeros += 8;
          acc = ((acc << 8) | b) >>> 0; cnt += 8;
        }
      };
      const bits = (s) => { if (s === 0) return 0; if (cnt < s) fill(); const v = (acc >>> (cnt - s)) & ((1 << s) - 1); cnt -= s; return v; };
      const sym = (t) => {
        if (cnt < 16) fill();
        const e = t.lut[(acc >>> (cnt - 9)) & 511];
        if (e) { cnt -= e >> 8; return e & 255; }
        for (let l = 10; l <= 16; l++) {
          const code = (acc >>> (cnt - l)) & ((1 << l) - 1);
          if (t.maxcode[l] >= 0 && code <= t.maxcode[l] && code >= t.mincode[l]) { cnt -= l; return t.vals[t.valptr[l] + code - t.mincode[l]]; }
        }
        throw new Error('哈夫曼码非法');
      };
      const realLeft = () => {
        const r = cnt - zeros;
        if (r < 0) throw new Error('熵数据不足');
        if (r >= 8) {                              // 个别编码器（如 jpeg-js）会多补一个全 1 的填充字节：全是 1 就当填充，其余视为数据异常
          if (r >= 16 || ((acc >>> zeros) & ((1 << r) - 1)) !== (1 << r) - 1) throw new Error('熵数据有多余内容');
        }
      };
      const block = (dcT, acT, dcI, acI) => {
        const s = sym(dcT);
        if (s > 15) throw new Error('DC 符号异常');
        const v = bits(s);
        push(((dcI << 29) | (s << 21) | (s << 16) | v) >>> 0); freq[dcI][s]++;
        let k = 1;
        while (k < 64) {
          const rs = sym(acT), r = rs >> 4, sz = rs & 15;
          if (sz === 0) {
            if (r === 15) { push(((acI << 29) | (0xF0 << 21)) >>> 0); freq[acI][0xF0]++; k += 16; continue; }
            if (r !== 0) throw new Error('EOBn 仅用于渐进式');
            push((acI << 29) >>> 0); freq[acI][0]++; break;
          }
          k += r;
          if (k > 63) throw new Error('系数游程越界');
          const v2 = bits(sz);
          push(((acI << 29) | (rs << 21) | (sz << 16) | v2) >>> 0); freq[acI][rs]++;
          k++;
        }
      };
      nt = 0; for (let i = 0; i < 8; i++) freq[i].fill(0);
      for (let mcu = 0; mcu < total; mcu++) {
        if (ri && mcu > 0 && mcu % ri === 0) {
          realLeft();
          acc = 0; cnt = 0; zeros = 0; hit = false;
          if (src[q] !== 0xFF || src[q + 1] !== 0xD0 + (rst & 7)) throw new Error('重启标记缺失');
          q += 2; rst++; push(0xFFFFFFFF);
        }
        for (let i = 0; i < sc.length; i++) {
          const s = sc[i], dT = dht[s.dcI], aT = dht[s.acI];
          for (let b = 0; b < perMcu[i]; b++) block(dT, aT, s.dcI, s.acI);
        }
      }
      realLeft();
      if (q + 1 >= n || src[q] !== 0xFF || src[q + 1] === 0x00) throw new Error('扫描数据后没有标记');

      /* ---- 重建哈夫曼表并写出 ---- */
      const used = []; for (const s of sc) { if (used.indexOf(s.dcI) < 0) used.push(s.dcI); if (used.indexOf(s.acI) < 0) used.push(s.acI); }
      emitScan(out, toks, nt, freq, used, src.subarray(mpos, end));
      if (scans === 0) first = { sc, perMcu, total, ri, ns };
      scans++;
      p = q; continue;
    } else {
      out.bytes(src.subarray(mpos, end)); segs.push({ m, s: mpos, e: end, post: scans > 0 });   // APPn / COM / DQT / 其它：原样
    }
    p = end;
  }
  if (!frame || !scans) throw new Error('没有图像数据');
  for (let i = eoi; i < n; i++) if (src[i] !== 0) return no('文件尾部带有附加数据（如动态照片、HDR 增益图），为避免破坏已跳过');
  out.byte(0xFF); out.byte(0xD9);
  let res = out.done(), mode = '基线优化';
  if (scans === 1 && first) {
    let pr = null;
    try { pr = progressive(src, frame, first, toks, nt, segs); } catch (e) { pr = null; }
    if (pr && pr.length < res.length) { res = pr; mode = '渐进式'; }
  }
  if (res.length >= n) return no('已是最优');
  return { data: res, note: mode };
}

/* ---------- EXIF：取出并把方向复位为 1（有损路径会把像素转正再重编码） ---------- */
function exifOf(src) {
  if (src[0] !== 0xFF || src[1] !== 0xD8) return null;
  let p = 2;
  while (p + 4 <= src.length) {
    if (src[p] !== 0xFF) return null;
    const m = src[p + 1];
    if (m === 0xDA || m === 0xD9) return null;
    if (m === 0xFF) { p++; continue; }
    const len = u16(src, p + 2);
    if (m === 0xE1 && len >= 14 && src[p + 4] === 0x45 && src[p + 5] === 0x78 && src[p + 6] === 0x69 && src[p + 7] === 0x66 && src[p + 8] === 0 && src[p + 9] === 0) {
      const body = src.slice(p + 4, p + 2 + len);
      try {
        const t = 6, dv = new DataView(body.buffer), le = body[t] === 0x49;
        const ifd = t + dv.getUint32(t + 4, le), cntE = dv.getUint16(ifd, le);
        for (let i = 0; i < cntE; i++) { const e = ifd + 2 + i * 12; if (e + 12 > body.length) break; if (dv.getUint16(e, le) === 0x0112) dv.setUint16(e + 8, 1, le); }
      } catch (e) { /* 方向复位失败就保持原样 */ }
      return body;
    }
    p += 2 + len;
  }
  return null;
}
function insertExif(jpg, payload) {
  if (!payload || payload.length + 2 > 65535) return jpg;
  let pos = 2;
  if (jpg[2] === 0xFF && jpg[3] === 0xE0) pos = 4 + u16(jpg, 4);
  const seg = new Uint8Array(4 + payload.length);
  seg[0] = 0xFF; seg[1] = 0xE1; seg[2] = (payload.length + 2) >> 8; seg[3] = (payload.length + 2) & 255; seg.set(payload, 4);
  const o = new Uint8Array(jpg.length + seg.length);
  o.set(jpg.subarray(0, pos)); o.set(seg, pos); o.set(jpg.subarray(pos), pos + seg.length);
  return o;
}
/* 有损路径的收尾：无损优化编码结果，再补回 EXIF */
function jpegFinish(jpg, exif) {
  const r = jpegOptimize(jpg);
  let d = r.data || jpg;
  if (exif) d = insertExif(d, exif);
  return { data: d };
}

/* =====================================================================
   PNG：保持像素不变的重压缩 —— 解滤波 → （可选）无损降色 → 重选滤波器 → 9 级 deflate
   所有辅助块（iCCP / gAMA / sRGB / pHYs / 文本…）原样保留；
   仅当颜色类型发生变化时，才丢弃依赖颜色类型的 PLTE / tRNS / bKGD / hIST / sBIT。
   ===================================================================== */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf, s, e) { let c = 0xFFFFFFFF; for (let i = s; i < e; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function mkChunk(type, data) {
  const o = new Uint8Array(12 + data.length), dv = new DataView(o.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) o[4 + i] = type.charCodeAt(i);
  o.set(data, 8); dv.setUint32(8 + data.length, crc32(o, 4, 8 + data.length));
  return o;
}
const SIG = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const DROP_ON_CONVERT = { PLTE: 1, tRNS: 1, bKGD: 1, hIST: 1, sBIT: 1 };

function readChunks(u8) {
  for (let i = 0; i < 8; i++) if (u8[i] !== SIG[i]) throw new Error('不是有效的 PNG');
  const items = []; let p = 8; const n = u8.length;
  while (p + 12 <= n) {
    const len = u32(u8, p), end = p + 12 + len;
    if (end > n) throw new Error('PNG 数据被截断');
    const type = String.fromCharCode(u8[p + 4], u8[p + 5], u8[p + 6], u8[p + 7]);
    items.push({ type, bytes: u8.subarray(p, end), data: u8.subarray(p + 8, p + 8 + len) });
    p = end; if (type === 'IEND') break;
  }
  if (!items.length || items[0].type !== 'IHDR' || items[items.length - 1].type !== 'IEND') throw new Error('PNG 结构异常');
  return items;
}

function unfilter(data, h, rb, bpp) {
  const out = new Uint8Array(h * rb);
  let ip = 0, op = 0;
  for (let y = 0; y < h; y++) {
    const f = data[ip++], pv = op - rb;
    if (f === 0) { for (let i = 0; i < rb; i++) out[op + i] = data[ip + i]; }
    else if (f === 1) { for (let i = 0; i < rb; i++) out[op + i] = (data[ip + i] + (i >= bpp ? out[op + i - bpp] : 0)) & 255; }
    else if (f === 2) { for (let i = 0; i < rb; i++) out[op + i] = (data[ip + i] + (y ? out[pv + i] : 0)) & 255; }
    else if (f === 3) { for (let i = 0; i < rb; i++) out[op + i] = (data[ip + i] + (((i >= bpp ? out[op + i - bpp] : 0) + (y ? out[pv + i] : 0)) >> 1)) & 255; }
    else if (f === 4) {
      for (let i = 0; i < rb; i++) {
        const a = i >= bpp ? out[op + i - bpp] : 0, b = y ? out[pv + i] : 0, c = (i >= bpp && y) ? out[pv + i - bpp] : 0;
        const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
        out[op + i] = (data[ip + i] + ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c))) & 255;
      }
    } else throw new Error('未知滤波器 ' + f);
    ip += rb; op += rb;
  }
  return out;
}

/* mode 'adaptive'：逐行在 5 种滤波器里取“绝对值和最小”的；mode 'none'：全部不滤波（调色板/低位深常常更优） */
function filterRows(pix, h, rb, bpp, mode) {
  const out = new Uint8Array(h * (rb + 1));
  if (mode === 'none') { for (let y = 0; y < h; y++) out.set(pix.subarray(y * rb, (y + 1) * rb), y * (rb + 1) + 1); return out; }
  const f1 = new Uint8Array(rb), f2 = new Uint8Array(rb), f3 = new Uint8Array(rb), f4 = new Uint8Array(rb), zero = new Uint8Array(rb);
  for (let y = 0; y < h; y++) {
    const cur = pix.subarray(y * rb, (y + 1) * rb), prev = y ? pix.subarray((y - 1) * rb, y * rb) : zero;
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
    for (let i = 0; i < rb; i++) {
      const x = cur[i], a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const v1 = (x - a) & 255, v2 = (x - b) & 255, v3 = (x - ((a + b) >> 1)) & 255;
      const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c);
      const v4 = (x - ((pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c))) & 255;
      f1[i] = v1; f2[i] = v2; f3[i] = v3; f4[i] = v4;
      s0 += x < 128 ? x : 256 - x; s1 += v1 < 128 ? v1 : 256 - v1; s2 += v2 < 128 ? v2 : 256 - v2;
      s3 += v3 < 128 ? v3 : 256 - v3; s4 += v4 < 128 ? v4 : 256 - v4;
    }
    let best = 0, bs = s0;
    if (s1 < bs) { best = 1; bs = s1; } if (s2 < bs) { best = 2; bs = s2; } if (s3 < bs) { best = 3; bs = s3; } if (s4 < bs) { best = 4; bs = s4; }
    const o = y * (rb + 1); out[o] = best;
    out.set(best === 0 ? cur : best === 1 ? f1 : best === 2 ? f2 : best === 3 ? f3 : f4, o + 1);
  }
  return out;
}

/* RGB(A) 8 位且颜色数 ≤ 256 → 调色板（位深按颜色数压到 1/2/4/8）。颜色多则返回 null。 */
function toPalette(img) {
  const { w, h, ct, pix } = img, ch = ct === 6 ? 4 : 3, np = w * h;
  const map = new Map(), keys = [], idx = new Uint8Array(np);
  let lk = -1, lid = 0;
  for (let i = 0, q = 0; i < np; i++, q += ch) {
    const k = ch === 4 ? (((pix[q] << 24) | (pix[q + 1] << 16) | (pix[q + 2] << 8) | pix[q + 3]) >>> 0) : ((pix[q] << 16) | (pix[q + 1] << 8) | pix[q + 2]);
    if (k === lk) { idx[i] = lid; continue; }
    let id = map.get(k);
    if (id === undefined) { if (keys.length >= 256) return null; id = keys.length; map.set(k, id); keys.push(k); }
    idx[i] = id; lk = k; lid = id;
  }
  const ent = keys.map((k) => ch === 4 ? [k >>> 24, (k >> 16) & 255, (k >> 8) & 255, k & 255] : [k >> 16, (k >> 8) & 255, k & 255, 255]);
  const order = ent.map((_, i) => i);
  order.sort((a, b) => ((ent[a][3] < 255 ? 0 : 1) - (ent[b][3] < 255 ? 0 : 1)) || (a - b));   // 带透明的排前面，tRNS 可截短
  const remap = new Uint8Array(ent.length); order.forEach((old, nw) => { remap[old] = nw; });
  const nc = ent.length, plte = new Uint8Array(nc * 3); let tl = 0;
  order.forEach((old, nw) => { plte[nw * 3] = ent[old][0]; plte[nw * 3 + 1] = ent[old][1]; plte[nw * 3 + 2] = ent[old][2]; if (ent[old][3] < 255) tl = nw + 1; });
  const trns = tl ? new Uint8Array(tl) : null;
  if (trns) order.forEach((old, nw) => { if (nw < tl) trns[nw] = ent[old][3]; });
  const depth = nc <= 2 ? 1 : nc <= 4 ? 2 : nc <= 16 ? 4 : 8, rb = Math.ceil(w * depth / 8);
  const out = new Uint8Array(rb * h);
  if (depth === 8) { for (let i = 0; i < np; i++) out[i] = remap[idx[i]]; }
  else {
    const per = 8 / depth;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) out[y * rb + ((x / per) | 0)] |= remap[idx[y * w + x]] << (8 - depth - (x % per) * depth);
  }
  return { w, h, depth, ct: 3, pix: out, rb, bpp: 1, plte, trns, converted: true };
}
function dropAlpha(img) {   // RGBA8 且全不透明 → RGB8
  const { w, h, pix } = img, np = w * h;
  for (let i = 3; i < np * 4; i += 4) if (pix[i] !== 255) return null;
  const out = new Uint8Array(np * 3);
  for (let i = 0, q = 0, r = 0; i < np; i++, q += 4, r += 3) { out[r] = pix[q]; out[r + 1] = pix[q + 1]; out[r + 2] = pix[q + 2]; }
  return { w, h, depth: 8, ct: 2, pix: out, rb: w * 3, bpp: 3, plte: null, trns: null, converted: true };
}

function deflateBest(img) {
  const strategies = (img.ct === 3 || img.depth < 8) ? ['adaptive', 'none'] : ['adaptive'];
  const big = img.h * (img.rb + 1) > 48 * 1048576;
  let best = null;
  for (const s of (big ? strategies.slice(0, 1) : strategies)) {
    const d = pako.deflate(filterRows(img.pix, img.h, img.rb, img.bpp, s), { level: 9, memLevel: 9 });
    if (!best || d.length < best.length) best = d;
  }
  return best;
}

function assemble(items, img, idat) {
  const parts = [SIG]; let idatDone = false;
  for (const it of items) {
    if (it.type === 'IDAT') {
      if (idatDone) continue; idatDone = true;
      if (img.plte) parts.push(mkChunk('PLTE', img.plte));
      if (img.trns) parts.push(mkChunk('tRNS', img.trns));
      parts.push(mkChunk('IDAT', idat));
    } else if (it.type === 'IHDR') {
      const d = new Uint8Array(13), dv = new DataView(d.buffer);
      dv.setUint32(0, img.w); dv.setUint32(4, img.h); d[8] = img.depth; d[9] = img.ct;
      parts.push(mkChunk('IHDR', d));
    } else if (img.converted && DROP_ON_CONVERT[it.type]) continue;
    else parts.push(it.bytes);
  }
  let tot = 0; for (const x of parts) tot += x.length;
  const o = new Uint8Array(tot); let w = 0; for (const x of parts) { o.set(x, w); w += x.length; }
  return o;
}

function encodePng(items, img, hasTrnsKey, skipIfNoReduction) {
  const cands = [];
  if (img.depth === 8 && (img.ct === 2 || img.ct === 6) && !hasTrnsKey) {
    const pal = toPalette(img);
    if (pal) cands.push(pal);
    else if (img.ct === 6) { const rgb = dropAlpha(img); if (rgb) cands.push(rgb); }
  }
  if (skipIfNoReduction && !cands.length) return null;     // 没有降色可能：只剩重压缩，收益有限
  cands.push(Object.assign({ converted: false }, img));
  const evalAll = img.w * img.h <= 2000000;
  let best = null, bestImg = null;
  for (const c of (evalAll ? cands : cands.slice(0, 1))) {
    const d = deflateBest(c);
    if (!best || d.length < best.length) { best = d; bestImg = c; }
  }
  return { out: assemble(items, bestImg, best), img: bestImg };
}

function pngOptimize(u8, target) {
  try {
    const items = readChunks(u8);
    if (items.some(c => c.type === 'acTL')) return no('APNG 动图暂不处理，保持原样');
    const ih = items[0].data, w = u32(ih, 0), h = u32(ih, 4), depth = ih[8], ct = ih[9], il = ih[12];
    if (il !== 0) return no('隔行（Adam7）PNG 暂不支持无损优化，保持原样');
    if (!CHANNELS[ct] || ih[10] !== 0 || ih[11] !== 0) return no('PNG 头部异常，保持原样');
    let tl = 0; for (const c of items) if (c.type === 'IDAT') tl += c.data.length;
    if (!tl) return no('PNG 没有图像数据');
    const z = new Uint8Array(tl); let o = 0; for (const c of items) if (c.type === 'IDAT') { z.set(c.data, o); o += c.data.length; }
    const raw = pako.inflate(z);
    const bppBits = CHANNELS[ct] * depth, rb = Math.ceil(w * bppBits / 8), bpp = Math.max(1, bppBits >> 3);
    if (raw.length < h * (rb + 1)) return no('PNG 图像数据不完整，保持原样');
    const pix = unfilter(raw, h, rb, bpp);
    const hasKey = ct === 2 && items.some(c => c.type === 'tRNS');
    const r = encodePng(items, { w, h, depth, ct, pix, rb, bpp, plte: null, trns: null }, hasKey, !!(target && u8.length > target * 1.5));
    if (!r) return no('无损无法达到目标，已跳过');
    if (r.out.length >= u8.length) return no('已是最优');
    const i = r.img;
    return { data: r.out, note: i.ct === 3 && ct !== 3 ? '转为 ' + (i.plte.length / 3) + ' 色调色板' : (i.ct === 2 && ct === 6 ? '去除全不透明的 Alpha 通道' : '') };
  } catch (e) { return no('无法处理此 PNG（' + (e && e.message || e) + '），保持原样'); }
}

/* 由 RGBA 像素无损生成 PNG（BMP → PNG 等） */
function pngFromRGBA(rgba, w, h) {
  const items = [{ type: 'IHDR' }, { type: 'IDAT' }, { type: 'IEND', bytes: mkChunk('IEND', new Uint8Array(0)) }];
  const px = new Uint8Array(rgba.buffer, rgba.byteOffset, w * h * 4);
  const rgb = dropAlpha({ w, h, pix: px });
  const img = rgb
    ? { w, h, depth: 8, ct: 2, pix: rgb.pix, rb: w * 3, bpp: 3, plte: null, trns: null }
    : { w, h, depth: 8, ct: 6, pix: px, rb: w * 4, bpp: 4, plte: null, trns: null };
  return { data: encodePng(items, img, false).out };
}

/* 强效模式的有损 PNG：UPNG 量化到调色板，再过一遍无损重压缩 */
function pngQuantize(rgba, w, h, colors) {
  const buf = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength ? rgba.buffer : rgba.slice().buffer;
  const q = new Uint8Array(UPNG.encode([buf], w, h, colors));
  const o = pngOptimize(q);
  return { data: o.data || q };
}

return { sniff, jpegOptimize, jpegFinish, exifOf, pngOptimize, pngFromRGBA, pngQuantize };
})();

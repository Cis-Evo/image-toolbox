// 把 src/template.html + libheif 解码器 + jpeg-js 编码器 内联成单文件 dist/heic2jpg.html
const fs = require('fs');
const path = require('path');
const read = (p) => fs.readFileSync(path.join(__dirname, p), 'utf8');

let jpeg = read('node_modules/jpeg-js/lib/encoder.js');

// 补丁：编码输出缓冲由普通数组换成可增长的 Uint8Array，大图时省内存
const byteBuf = `function ByteBuf(){this.a=new Uint8Array(1<<20);this.n=0;}
ByteBuf.prototype.push=function(v){if(this.n===this.a.length){var b=new Uint8Array(this.a.length*2);b.set(this.a);this.a=b;}this.a[this.n++]=v;};
ByteBuf.prototype.done=function(){return this.a.slice(0,this.n);};
`;
const patches = [
  ['var byteout = [];', 'var byteout = new ByteBuf();'],
  ['byteout = new Array();', 'byteout = new ByteBuf();'],
  ['return new Uint8Array(byteout);', 'return byteout.done();'],
];
for (const [from, to] of patches) {
  if (!jpeg.includes(from)) throw new Error('jpeg-js 版本不匹配，补丁点不存在: ' + from);
  jpeg = jpeg.replace(from, () => to);
}
jpeg = byteBuf + jpeg;

const heif = read('node_modules/libheif-js/libheif-wasm/libheif-bundle.js');
if (/<\/script/i.test(jpeg + heif)) throw new Error('内联脚本含有 </script，无法安全内联');

const out = read('src/template.html')
  .replace('/*__JPEG__*/', () => jpeg)
  .replace('/*__HEIF__*/', () => heif);

fs.mkdirSync(path.join(__dirname, 'dist'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'dist/heic2jpg.html'), out);
console.log('built dist/heic2jpg.html', (out.length / 1048576).toFixed(2) + ' MB');

// 把 src/compress.template.html + 内核与流水线（pako + UPNG + src/engine.js + src/pipeline.js）内联成单文件 dist/imgcompress.html
// 内核放在 <script type="text/plain"> 里，页面运行时再交给 Web Worker 执行
const engine = [
  read('node_modules/pako/dist/pako.min.js'),
  read('node_modules/upng-js/UPNG.js'),
  read('src/engine.js'),
  read('src/pipeline.js'),
].join('\n;\n');
if (/<\/script|<!--/i.test(engine)) throw new Error('内核脚本含有 </script 或 <!--，无法安全内联');

const compress = read('src/compress.template.html').replace('/*__ENGINE__*/', () => engine);
fs.writeFileSync(path.join(__dirname, 'dist/imgcompress.html'), compress);
console.log('built dist/imgcompress.html', (compress.length / 1024).toFixed(0) + ' KB');

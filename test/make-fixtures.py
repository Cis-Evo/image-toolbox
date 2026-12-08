#!/usr/bin/env python3
"""生成内核测试用的结构样本到 test/fixtures/（该目录不提交）。
需要 Pillow；非交错多扫描样本还需要 jpegtran（libjpeg-turbo-progs）。缺什么就跳过什么，对应测试会自动 skip。
这些结构 jpeg-js 编不出来：重启间隔、灰度、4:2:2、多扫描、16 位灰度、1 位、灰度+Alpha、4 位调色板。"""
import io, math, os, random, shutil, subprocess, sys
from PIL import Image

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'fixtures')
os.makedirs(OUT, exist_ok=True)

def photo(w, h, seed=7):
    """确定性的“像照片”的图：平滑渐变 + 正弦纹理 + 噪点"""
    r = random.Random(seed); im = Image.new('RGB', (w, h)); px = im.load()
    for y in range(h):
        for x in range(w):
            g = x * 160 // max(1, w) + y * 60 // max(1, h)
            px[x, y] = (min(255, g + r.randrange(24)), max(0, 255 - g + int(20 * math.sin(x / 5)) + r.randrange(24)),
                        max(0, min(255, 90 + int(40 * math.cos(y / 7)) + r.randrange(24))))
    return im

def save(name, data): open(os.path.join(OUT, name + '.bin'), 'wb').write(data)
def jpg(im, **kw): b = io.BytesIO(); im.save(b, 'JPEG', **kw); return b.getvalue()
def png(im, **kw): b = io.BytesIO(); im.save(b, 'PNG', **kw); return b.getvalue()

save('jpeg_restart_420', jpg(photo(96, 64), quality=80, subsampling=2, restart_marker_blocks=5))
# 小图 + 每个 MCU 一个重启间隔：渐进式往往不划算，基线输出会带 RST 标记（含 D7→D0 回绕）；多做几个变体，测试挑基线胜出的
for i, (w, h, q) in enumerate([(64, 48, 96), (48, 48, 98), (80, 32, 95), (72, 40, 97)]):
    save('jpeg_restart_tiny_%d' % i, jpg(photo(w, h, 11 + i), quality=q, subsampling=2, restart_marker_blocks=1))
save('jpeg_gray', jpg(photo(80, 56).convert('L'), quality=85))
save('jpeg_422', jpg(photo(72, 40), quality=80, subsampling=1))
save('jpeg_444_odd', jpg(photo(53, 37), quality=85, subsampling=0))
if shutil.which('jpegtran'):
    open('/tmp/_ms_in.jpg', 'wb').write(jpg(photo(64, 48), quality=80, subsampling=2))
    open('/tmp/_scans.txt', 'w').write('0: 0 63 0 0;\n1: 0 63 0 0;\n2: 0 63 0 0;\n')
    subprocess.run(['jpegtran', '-scans', '/tmp/_scans.txt', '-outfile', '/tmp/_ms_out.jpg', '/tmp/_ms_in.jpg'], check=True)
    save('jpeg_multiscan', open('/tmp/_ms_out.jpg', 'rb').read())
else:
    print('未找到 jpegtran，跳过 jpeg_multiscan', file=sys.stderr)

g16 = Image.new('I;16', (40, 30)); g16.putdata([((x * 257 * 3 + y * 1021) & 0xFFFF) for y in range(30) for x in range(40)])
save('png_gray16', png(g16))
save('png_1bit', png(photo(61, 20).convert('1')))
save('png_graya', png(photo(33, 21).convert('LA')))
save('png_pal4', png(photo(37, 25).quantize(12)))
print('已生成 %d 个样本到 %s' % (len(os.listdir(OUT)), OUT))

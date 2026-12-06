# 앱 아이콘(PNG) 만들기 — 외부 라이브러리 없이 캔들 3개를 그린다.  실행: python dev/make_icons.py
import os, struct, zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BG, PANEL = (13, 15, 19), (24, 27, 36)
RED, BLUE, VIOLET = (242, 72, 91), (63, 140, 255), (139, 123, 255)


def png(path, w, h, px):
    raw = b''.join(b'\x00' + bytes(px[y * w * 3:(y + 1) * w * 3]) for y in range(h))
    chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
    with open(path, 'wb') as f:
        f.write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', w, h, 8, 2, 0, 0, 0)) + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))


def icon(size, name):
    s = size / 100.0
    px = bytearray(BG * (size * size))

    def rect(x0, y0, x1, y1, c):
        for y in range(max(0, int(y0 * s)), min(size, int(y1 * s))):
            for x in range(max(0, int(x0 * s)), min(size, int(x1 * s))):
                i = (y * size + x) * 3
                px[i:i + 3] = bytes(c)

    def line(x0, y0, x1, y1, c, wd):  # 굵은 선(원 찍기)
        n = int(max(abs(x1 - x0), abs(y1 - y0)) * s) + 1
        r = wd * s / 2
        for k in range(n + 1):
            cx, cy = (x0 + (x1 - x0) * k / n) * s, (y0 + (y1 - y0) * k / n) * s
            for y in range(int(cy - r), int(cy + r) + 1):
                for x in range(int(cx - r), int(cx + r) + 1):
                    if 0 <= x < size and 0 <= y < size and (x - cx) ** 2 + (y - cy) ** 2 <= r * r:
                        i = (y * size + x) * 3
                        px[i:i + 3] = bytes(c)

    rect(14, 14, 86, 86, PANEL)
    # 캔들: (가운데x, 몸통 위, 몸통 아래, 꼬리 위, 꼬리 아래, 색)
    for cx, bt, bb, wt, wb, c in [(33, 52, 70, 46, 76, BLUE), (50, 40, 60, 33, 66, RED), (67, 26, 50, 20, 56, RED)]:
        rect(cx - 1.4, wt, cx + 1.4, wb, c)
        rect(cx - 6, bt, cx + 6, bb, c)
    line(24, 62, 42, 50, VIOLET, 3.2)
    line(42, 50, 58, 40, VIOLET, 3.2)
    line(58, 40, 77, 24, VIOLET, 3.2)
    png(os.path.join(ROOT, name), size, size, px)


for size, name in [(192, 'icon-192.png'), (512, 'icon-512.png'), (180, 'apple-touch-icon.png')]:
    icon(size, name)
    print('만듦', name)

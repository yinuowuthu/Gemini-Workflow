r"""量成品图：字面高度、方框左右内边距、外围留白。

用法：python measure.py out\example.png
判据：同一张图里所有方框的左右内边距差不超过 12px，正文行高一致。
内边距一边 11 一边 45，就是文字没居中，Visio 里手工插过换行。
"""
import sys

import numpy as np
from PIL import Image

DARK = 140      # 找文字带用
INK = 180       # 量文字左右边界用，浅一点才收得住细笔画


def runs(mask, gap=1):
    out, start = [], None
    for i, v in enumerate(mask):
        if v and start is None:
            start = i
        elif not v and start is not None:
            out.append((start, i - 1))
            start = None
    if start is not None:
        out.append((start, len(mask) - 1))
    merged = []
    for r in out:
        if merged and r[0] - merged[-1][1] - 1 < gap:
            merged[-1] = (merged[-1][0], r[1])
        else:
            merged.append(r)
    return merged


def borders(a, y, w):
    """在某一横行上找竖直边线：比左右各 6px 都暗的窄谷。"""
    row = a[y, :].astype(int)
    dip = np.zeros(w, bool)
    for x in range(6, w - 6):
        if row[x] < row[x - 6] - 10 and row[x] < row[x + 6] - 10:
            dip[x] = True
    return [r for r in runs(dip, 2) if r[1] - r[0] <= 4]


def main(path):
    a = np.asarray(Image.open(path).convert('L'))
    h, w = a.shape
    dark = a < DARK
    bands = [r for r in runs(dark.any(axis=1), 3) if r[1] - r[0] + 1 > 20]
    rows, cols = dark.any(axis=1), dark.any(axis=0)
    top = runs(rows)[0][0]
    bottom = h - 1 - runs(rows)[-1][1]
    left = runs(cols)[0][0]
    right = w - 1 - runs(cols)[-1][1]

    print(f'{path}  {w}x{h}')
    print(f'外围留白 top={top} bottom={bottom} left={left} right={right}')
    if abs(left - right) > 12:
        print('  FAIL 左右留白不对称')

    fails = 0
    for bi, (y0, y1) in enumerate(bands):
        edges = []
        for dy in (44, 38, 32, 26, 20):
            if y0 - dy < 2:
                continue
            edges = borders(a, y0 - dy, w)
            if len(edges) >= 6:
                break
        text = runs((a[y0:y1 + 1, :] < INK).any(axis=0), 12)
        line_h = y1 - y0 + 1
        print(f'band{bi} y{y0}-{y1} 行高={line_h} 框数={len(edges) // 2}')
        if len(edges) < 6:
            print('    没找到框边线，只报行高')
            continue
        for k in range(0, len(edges) - 1, 2):
            L = (edges[k][0] + edges[k][1]) // 2
            R = (edges[k + 1][0] + edges[k + 1][1]) // 2
            inside = [t for t in text if L - 3 <= (t[0] + t[1]) / 2 <= R + 3]
            if not inside:
                continue
            t0 = min(t[0] for t in inside)
            t1 = max(t[1] for t in inside)
            pad_l, pad_r = t0 - L, R - t1
            flag = '  <- 没居中' if abs(pad_l - pad_r) > 12 else ''
            if flag:
                fails += 1
            print(f'    框 {L}-{R} 宽{R - L + 1}  文字 {t0}-{t1} 宽{t1 - t0 + 1}  左{pad_l} 右{pad_r}{flag}')
    print('内边距检查：' + ('通过' if fails == 0 else f'{fails} 个框不居中'))


if __name__ == '__main__':
    for p in sys.argv[1:]:
        main(p)

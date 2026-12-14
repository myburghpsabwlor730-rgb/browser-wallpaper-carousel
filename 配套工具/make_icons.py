# -*- coding: utf-8 -*-
"""从一张横图生成扩展图标（居中裁成 1:1，输出 16/32/48/128）

用法：
    python make_icons.py                 # 默认用同目录的 图标源.png
    python make_icons.py <图片路径>
"""
import os
import sys

from PIL import Image

ROOT = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(os.path.dirname(ROOT), "icons")
SRC = sys.argv[1] if len(sys.argv) > 1 else os.path.join(ROOT, "图标源.png")

img = Image.open(SRC).convert("RGB")
w, h = img.size
side = min(w, h)
left = (w - side) // 2
top = (h - side) // 2
img = img.crop((left, top, left + side, top + side))

os.makedirs(OUT, exist_ok=True)
for size in (16, 32, 48, 128):
    img.resize((size, size), Image.LANCZOS).save(os.path.join(OUT, f"icon{size}.png"))
    print("wrote", size)
print("source:", SRC, (w, h))

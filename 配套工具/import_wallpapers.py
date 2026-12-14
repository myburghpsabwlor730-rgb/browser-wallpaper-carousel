# -*- coding: utf-8 -*-
"""ASCII-named launcher: runs the Chinese-named 导入壁纸.py next to this file.

Kept separate so 导入壁纸.bat can stay pure ASCII (encoding-proof on any console).
"""
import os
import runpy
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
TARGET = os.path.join(HERE, "导入壁纸.py")

if not os.path.isfile(TARGET):
    sys.exit(f"missing script: {TARGET}")

runpy.run_path(TARGET, run_name="__main__")

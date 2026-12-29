#!/usr/bin/env python3
"""
Work Louder x Figma Creator Micro (VID 0x574C, PID 0xE6E3) controller & HID bridge for Terrain.

Features (zero third-party dependencies, pure macOS IOKit via ctypes):
  - VIA v12 Raw HID (UsagePage 0xFF60, Usage 0x61): read/write EEPROM keymaps, encoders,
    macros, backups, and live diffuse underglow RGB LED control.
  - Exclusive HID listener (`listen`): seizes ONLY the Creator Micro keyboard interface
    (hot-plug aware), emits decoded physical control IDs (`K1`..`K12`, `D1_*`, `D2_*`) as
    NDJSON on stdout, and accepts live LED commands on stdin.
  - Versioned layout config management (`macropad/configs/*.json` + `macropad/config.json`).
"""

from __future__ import annotations

import argparse
import colorsys
import ctypes
import ctypes.util
import json
import os
import select
import signal
import sys
import time
from pathlib import Path
from typing import Any

# Gen 1: Work Louder x Figma Creator Micro (QMK/VIA)
VID = 0x574C
PID = 0xE6E3
RAW_USAGE_PAGE = 0xFF60
RAW_USAGE = 0x61
KBD_USAGE_PAGE = 0x0001
KBD_USAGE = 0x0006
NKRO_USAGE = 0x0002
ROWS = 4
COLS = 4
ENCODERS = 2

# Gen 2: Work Louder Creator Micro 2 (ESP32-S3, Raw HID JSON-RPC)
CM2_VID = 0x303A
CM2_PIDS = {0x8297, 0x8298}
CM2_VENDOR_UP = 0xFF00
CM2_VENDOR_U = 0x0001
CM2_REPORT_ID = 0x06
CM2_CH_RPC = 2
CM2_CHUNK = 61

CM2_AG_TO_CONTROL: dict[str, str] = {
    **{f"AG{i:02d}": f"K{i + 1}" for i in range(13)},
    "AG13": "D1_CW",
    "AG14": "D1_CCW",
    "AG15": "J_DOWN",
    "AG16": "J_LEFT",
    "AG17": "J_UP",
    "AG18": "J_RIGHT",
    "AG19": "D1_CLICK",
}
CM2_HOLDABLE: set[str] = {f"K{i + 1}" for i in range(13)} | {"D1_CLICK"}

ROOT_DIR = Path(__file__).resolve().parent.parent
MACROPAD_DIR = ROOT_DIR / "macropad"
CONFIGS_DIR = MACROPAD_DIR / "configs"
ACTIVE_CONFIG_FILE = MACROPAD_DIR / "config.json"
STOCK_BACKUP_FILE = MACROPAD_DIR / "backups" / "stock_figma_backup.json"

# VIA protocol v12 command IDs
ID_GET_PROTOCOL_VERSION = 0x01
ID_DYNAMIC_KEYMAP_GET_KEYCODE = 0x04
ID_DYNAMIC_KEYMAP_SET_KEYCODE = 0x05
ID_CUSTOM_SET_VALUE = 0x07
ID_CUSTOM_GET_VALUE = 0x08
ID_DYNAMIC_KEYMAP_MACRO_GET_COUNT = 0x0C
ID_DYNAMIC_KEYMAP_MACRO_GET_BUFFER_SIZE = 0x0D
ID_DYNAMIC_KEYMAP_MACRO_GET_BUFFER = 0x0E
ID_DYNAMIC_KEYMAP_MACRO_SET_BUFFER = 0x0F
ID_DYNAMIC_KEYMAP_GET_LAYER_COUNT = 0x11
ID_DYNAMIC_KEYMAP_GET_ENCODER = 0x14
ID_DYNAMIC_KEYMAP_SET_ENCODER = 0x15

# VIA lighting channel 2 = qmk_rgblight (the diffuse underglow around the pad)
CH_RGBLIGHT = 2
RGBLIGHT_BRIGHTNESS = 1
RGBLIGHT_EFFECT = 2
RGBLIGHT_SPEED = 3
RGBLIGHT_COLOR = 4

# Canonical 1-to-1 physical control -> QMK keycode map (flashed ONCE to all 4 layers).
# Uses ONLY macOS-supported non-printing F-keys: F13, F16-F20 (skips F14/F15 brightness
# and skips F21-F24 which macOS HIToolbox drops).
# 6 F-keys x 3 modifier combinations (none, Shift, Ctrl+Shift) = 18 unique controls.
# Format: control_id -> (kind, loc, qmk_keycode, hid_usage, needs_ctrl, needs_shift)
TERRAIN_HARDWARE_MAP: dict[str, tuple[str, tuple[int, ...], int, int, bool, bool]] = {
    "K1":       ("key", (0, 1), 0x0068, 0x68, False, False),  # F13
    "K2":       ("key", (0, 2), 0x006B, 0x6B, False, False),  # F16
    "K3":       ("key", (1, 0), 0x006C, 0x6C, False, False),  # F17
    "K4":       ("key", (1, 1), 0x006D, 0x6D, False, False),  # F18
    "K5":       ("key", (1, 2), 0x006E, 0x6E, False, False),  # F19
    "K6":       ("key", (1, 3), 0x006F, 0x6F, False, False),  # F20
    "K7":       ("key", (2, 0), 0x0268, 0x68, False, True),   # Shift+F13
    "K8":       ("key", (2, 1), 0x026B, 0x6B, False, True),   # Shift+F16
    "K9":       ("key", (2, 2), 0x026C, 0x6C, False, True),   # Shift+F17
    "K10":      ("key", (2, 3), 0x026D, 0x6D, False, True),   # Shift+F18
    "K11":      ("key", (3, 1), 0x026E, 0x6E, False, True),   # Shift+F19
    "K12":      ("key", (3, 2), 0x026F, 0x6F, False, True),   # Shift+F20
    "D1_CCW":   ("enc", (0, 0), 0x0368, 0x68, True,  True),   # Ctrl+Shift+F13
    "D1_CW":    ("enc", (0, 1), 0x036B, 0x6B, True,  True),   # Ctrl+Shift+F16
    "D1_CLICK": ("key", (0, 0), 0x036C, 0x6C, True,  True),   # Ctrl+Shift+F17
    "D2_CCW":   ("enc", (1, 0), 0x036D, 0x6D, True,  True),   # Ctrl+Shift+F18
    "D2_CW":    ("enc", (1, 1), 0x036E, 0x6E, True,  True),   # Ctrl+Shift+F19
    "D2_CLICK": ("key", (0, 3), 0x036F, 0x6F, True,  True),   # Ctrl+Shift+F20
}

HID_TO_CONTROL: dict[tuple[int, bool, bool], str] = {
    (usage, ctrl, shift): cid for cid, (_, _, _, usage, ctrl, shift) in TERRAIN_HARDWARE_MAP.items()
}

# Basic QMK keycodes for dump / manual set-key
BASIC_KEYCODES: dict[int, str] = {
    0x0000: "KC_NO",
    0x0001: "KC_TRNS",
    **{0x0004 + i: f"KC_{chr(ord('A') + i)}" for i in range(26)},
    0x001E: "KC_1", 0x001F: "KC_2", 0x0020: "KC_3", 0x0021: "KC_4", 0x0022: "KC_5",
    0x0023: "KC_6", 0x0024: "KC_7", 0x0025: "KC_8", 0x0026: "KC_9", 0x0027: "KC_0",
    0x0028: "KC_ENT", 0x0029: "KC_ESC", 0x002A: "KC_BSPC", 0x002B: "KC_TAB",
    0x002C: "KC_SPC", 0x002D: "KC_MINS", 0x002E: "KC_EQL", 0x002F: "KC_LBRC",
    0x0030: "KC_RBRC", 0x0031: "KC_BSLS", 0x0033: "KC_SCLN", 0x0034: "KC_QUOT",
    0x0035: "KC_GRV", 0x0036: "KC_COMM", 0x0037: "KC_DOT", 0x0038: "KC_SLSH",
    0x0039: "KC_CAPS",
    **{0x003A + i: f"KC_F{i + 1}" for i in range(12)},
    0x0049: "KC_INS", 0x004A: "KC_HOME", 0x004B: "KC_PGUP", 0x004C: "KC_DEL",
    0x004D: "KC_END", 0x004E: "KC_PGDN", 0x004F: "KC_RGHT", 0x0050: "KC_LEFT",
    0x0051: "KC_DOWN", 0x0052: "KC_UP",
    **{0x0068 + i: f"KC_F{i + 13}" for i in range(12)},
    0x00A8: "KC_MUTE", 0x00A9: "KC_VOLU", 0x00AA: "KC_VOLD",
    0x00AB: "KC_MNXT", 0x00AC: "KC_MPRV", 0x00AE: "KC_MPLY",
    0x00D9: "MS_WHLU", 0x00DA: "MS_WHLD", 0x00DB: "MS_WHLL", 0x00DC: "MS_WHLR",
    0x00E0: "KC_LCTL", 0x00E1: "KC_LSFT", 0x00E2: "KC_LALT", 0x00E3: "KC_LGUI",
    0x00E4: "KC_RCTL", 0x00E5: "KC_RSFT", 0x00E6: "KC_RALT", 0x00E7: "KC_RGUI",
    0x7820: "RM_TOGG",
}

NAME_TO_CODE: dict[str, int] = {v: k for k, v in BASIC_KEYCODES.items()}
ALIASES: dict[str, int] = {
    "NO": 0x0000, "NONE": 0x0000, "TRNS": 0x0001,
    "ENTER": 0x0028, "RETURN": 0x0028, "ESC": 0x0029, "ESCAPE": 0x0029,
    "BACKSPACE": 0x002A, "BSPC": 0x002A, "TAB": 0x002B, "SPACE": 0x002C, "SPC": 0x002C,
    "-": 0x002D, "MINUS": 0x002D, "=": 0x002E, "EQUAL": 0x002E, "PLUS": 0x002E,
    "[": 0x002F, "]": 0x0030, "\\": 0x0031, ";": 0x0033, "'": 0x0034, "`": 0x0035,
    ",": 0x0036, ".": 0x0037, "/": 0x0038, "SLASH": 0x0038,
    "HOME": 0x004A, "PGUP": 0x004B, "DEL": 0x004C, "END": 0x004D, "PGDN": 0x004E,
    "RIGHT": 0x004F, "LEFT": 0x0050, "DOWN": 0x0051, "UP": 0x0052,
    "MUTE": 0x00A8, "VOLU": 0x00A9, "VOLD": 0x00AA,
    "MNXT": 0x00AB, "MPRV": 0x00AC, "MPLY": 0x00AE,
    "WHEEL_UP": 0x00D9, "WHEEL_DOWN": 0x00DA, "WHEEL_LEFT": 0x00DB, "WHEEL_RIGHT": 0x00DC,
    "RGB_TOG": 0x7820,
}
for _i in range(26):
    ALIASES[chr(ord("A") + _i)] = 0x0004 + _i
for _i, _ch in enumerate("1234567890"):
    ALIASES[_ch] = 0x001E + _i
for _i in range(1, 25):
    ALIASES[f"F{_i}"] = (0x003A + _i - 1) if _i <= 12 else (0x0068 + _i - 13)

MOD_BITS = {
    "CTRL": 0x0100, "CTL": 0x0100, "LCTL": 0x0100,
    "SHIFT": 0x0200, "SFT": 0x0200, "LSFT": 0x0200,
    "ALT": 0x0400, "OPT": 0x0400, "LALT": 0x0400,
    "CMD": 0x0800, "GUI": 0x0800, "SUPER": 0x0800, "LGUI": 0x0800,
}

PRETTY_KEY: dict[int, str] = {
    0x0028: "Enter", 0x0029: "Esc", 0x002A: "Bksp", 0x002B: "Tab", 0x002C: "Space",
    0x002D: "-", 0x002E: "=", 0x002F: "[", 0x0030: "]", 0x0031: "\\",
    0x0033: ";", 0x0034: "'", 0x0035: "`", 0x0036: ",", 0x0037: ".", 0x0038: "/",
    0x004A: "Home", 0x004B: "PgUp", 0x004C: "Del", 0x004D: "End", 0x004E: "PgDn",
    0x004F: "Right", 0x0050: "Left", 0x0051: "Down", 0x0052: "Up",
    0x00A8: "Mute", 0x00A9: "Vol+", 0x00AA: "Vol-", 0x00AB: "Next", 0x00AC: "Prev", 0x00AE: "Play",
    0x00D9: "WheelUp", 0x00DA: "WheelDn", 0x00DB: "WheelL", 0x00DC: "WheelR",
}


def decode_keycode(kc: int) -> str:
    if kc == 0x0000:
        return "---"
    if kc == 0x0001:
        return "TRNS"
    if kc == 0x7820:
        return "RGB_TOG"
    if 0x5200 <= kc <= 0x521F:
        return f"TO({kc & 0x1F})"
    if 0x5220 <= kc <= 0x523F:
        return f"MO({kc & 0x1F})"
    if 0x7700 <= kc <= 0x770F:
        return f"MACRO({kc & 0x0F})"
    if 0x0100 <= kc <= 0x1FFF:
        mods = []
        mod_byte = (kc >> 8) & 0x1F
        if mod_byte & 0x01:
            mods.append("Ctrl")
        if mod_byte & 0x02:
            mods.append("Shift")
        if mod_byte & 0x04:
            mods.append("Opt")
        if mod_byte & 0x08:
            mods.append("Cmd")
        base = kc & 0xFF
        base_str = PRETTY_KEY.get(base) or BASIC_KEYCODES.get(base, f"0x{base:02x}").removeprefix("KC_")
        return "+".join(mods + [base_str])
    if kc in PRETTY_KEY:
        return PRETTY_KEY[kc]
    if kc in BASIC_KEYCODES:
        return BASIC_KEYCODES[kc].removeprefix("KC_")
    return f"0x{kc:04x}"


def parse_keycode(spec: str) -> int:
    s = spec.strip()
    if s.lower().startswith("0x"):
        return int(s, 16)
    up = s.upper()
    if up.startswith("TO(") and up.endswith(")"):
        return 0x5200 | int(up[3:-1])
    if up.startswith("MO(") and up.endswith(")"):
        return 0x5220 | int(up[3:-1])
    if up.startswith("MACRO(") and up.endswith(")"):
        return 0x7700 | int(up[6:-1])
    if up in NAME_TO_CODE:
        return NAME_TO_CODE[up]
    if up in ALIASES:
        return ALIASES[up]
    if "+" in up:
        parts = [p.strip() for p in up.split("+")]
        mods = 0
        for p in parts[:-1]:
            if p not in MOD_BITS:
                raise ValueError(f"Unknown modifier: {p!r}")
            mods |= MOD_BITS[p]
        base = parse_keycode(parts[-1])
        if base > 0xFF:
            raise ValueError(f"Modifier combo requires basic key, got {parts[-1]!r} (0x{base:04x})")
        return mods | base
    raise ValueError(f"Unrecognized keycode spec: {spec!r}")


# ==================== macOS IOKit / CoreFoundation bindings ====================

def _load_iokit():
    io = ctypes.cdll.LoadLibrary(ctypes.util.find_library("IOKit"))
    cf = ctypes.cdll.LoadLibrary(ctypes.util.find_library("CoreFoundation"))

    cf.CFStringCreateWithCString.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_uint32]
    cf.CFStringCreateWithCString.restype = ctypes.c_void_p
    cf.CFNumberGetValue.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p]
    cf.CFNumberGetValue.restype = ctypes.c_bool
    cf.CFSetGetCount.argtypes = [ctypes.c_void_p]
    cf.CFSetGetCount.restype = ctypes.c_long
    cf.CFSetGetValues.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_void_p)]
    cf.CFArrayGetCount.argtypes = [ctypes.c_void_p]
    cf.CFArrayGetCount.restype = ctypes.c_long
    cf.CFArrayGetValueAtIndex.argtypes = [ctypes.c_void_p, ctypes.c_long]
    cf.CFArrayGetValueAtIndex.restype = ctypes.c_void_p
    cf.CFDictionaryGetValue.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    cf.CFDictionaryGetValue.restype = ctypes.c_void_p
    cf.CFRelease.argtypes = [ctypes.c_void_p]
    cf.CFRunLoopGetCurrent.restype = ctypes.c_void_p
    cf.CFRunLoopRunInMode.argtypes = [ctypes.c_void_p, ctypes.c_double, ctypes.c_bool]
    cf.CFRunLoopRunInMode.restype = ctypes.c_int32

    io.IOHIDManagerCreate.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    io.IOHIDManagerCreate.restype = ctypes.c_void_p
    io.IOHIDManagerSetDeviceMatching.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    io.IOHIDManagerOpen.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    io.IOHIDManagerOpen.restype = ctypes.c_int
    io.IOHIDManagerClose.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    io.IOHIDManagerClose.restype = ctypes.c_int
    io.IOHIDManagerScheduleWithRunLoop.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    io.IOHIDManagerCopyDevices.argtypes = [ctypes.c_void_p]
    io.IOHIDManagerCopyDevices.restype = ctypes.c_void_p

    io.IOHIDDeviceGetProperty.argtypes = [ctypes.c_void_p, ctypes.c_void_p]
    io.IOHIDDeviceGetProperty.restype = ctypes.c_void_p
    io.IOHIDDeviceOpen.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    io.IOHIDDeviceOpen.restype = ctypes.c_int
    io.IOHIDDeviceClose.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
    io.IOHIDDeviceClose.restype = ctypes.c_int
    io.IOHIDDeviceScheduleWithRunLoop.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    io.IOHIDDeviceUnscheduleFromRunLoop.argtypes = [ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p]
    io.IOHIDDeviceSetReport.argtypes = [
        ctypes.c_void_p, ctypes.c_int, ctypes.c_long, ctypes.POINTER(ctypes.c_uint8), ctypes.c_long
    ]
    io.IOHIDDeviceSetReport.restype = ctypes.c_int

    io.IOHIDValueGetElement.argtypes = [ctypes.c_void_p]
    io.IOHIDValueGetElement.restype = ctypes.c_void_p
    io.IOHIDValueGetIntegerValue.argtypes = [ctypes.c_void_p]
    io.IOHIDValueGetIntegerValue.restype = ctypes.c_long
    io.IOHIDElementGetUsagePage.argtypes = [ctypes.c_void_p]
    io.IOHIDElementGetUsagePage.restype = ctypes.c_uint32
    io.IOHIDElementGetUsage.argtypes = [ctypes.c_void_p]
    io.IOHIDElementGetUsage.restype = ctypes.c_uint32

    return io, cf


def _get_int_prop(io, cf, dev: Any, key: str) -> int | None:
    k = cf.CFStringCreateWithCString(None, key.encode("utf-8"), 0x08000100)
    val = io.IOHIDDeviceGetProperty(dev, k)
    cf.CFRelease(k)
    if not val:
        return None
    num = ctypes.c_int32()
    if cf.CFNumberGetValue(val, 3, ctypes.byref(num)):
        return num.value
    return None


def _has_usage_pair(io, cf, dev: Any, want_up: int, want_u: int) -> bool:
    k = cf.CFStringCreateWithCString(None, b"DeviceUsagePairs", 0x08000100)
    arr = io.IOHIDDeviceGetProperty(dev, k)
    cf.CFRelease(k)
    if not arr:
        return False
    kup = cf.CFStringCreateWithCString(None, b"DeviceUsagePage", 0x08000100)
    ku = cf.CFStringCreateWithCString(None, b"DeviceUsage", 0x08000100)
    try:
        cnt = cf.CFArrayGetCount(arr)
        for i in range(cnt):
            d = cf.CFArrayGetValueAtIndex(arr, i)
            v_up = cf.CFDictionaryGetValue(d, kup)
            v_u = cf.CFDictionaryGetValue(d, ku)
            n_up, n_u = ctypes.c_int32(), ctypes.c_int32()
            if (
                v_up and v_u
                and cf.CFNumberGetValue(v_up, 3, ctypes.byref(n_up))
                and cf.CFNumberGetValue(v_u, 3, ctypes.byref(n_u))
                and n_up.value == want_up
                and n_u.value == want_u
            ):
                return True
        return False
    finally:
        cf.CFRelease(kup)
        cf.CFRelease(ku)


def _drain_json(accum: str) -> tuple[list[dict[str, Any]], str]:
    out: list[dict[str, Any]] = []
    depth = 0
    start = -1
    in_str = False
    esc = False
    i = 0
    while i < len(accum):
        c = accum[i]
        if in_str:
            if esc:
                esc = False
            elif c == "\\":
                esc = True
            elif c == '"':
                in_str = False
        else:
            if c == '"':
                in_str = True
            elif c == "{":
                if depth == 0:
                    start = i
                depth += 1
            elif c == "}" and depth > 0:
                depth -= 1
                if depth == 0:
                    try:
                        obj = json.loads(accum[start : i + 1])
                        if isinstance(obj, dict):
                            out.append(obj)
                    except Exception:
                        pass
                    accum = accum[i + 1 :]
                    i = -1
                    start = -1
        i += 1
    if len(accum) > 8192:
        accum = ""
    return out, accum


def _qmk_hsv_to_rgb24(hue: int, sat: int) -> int:
    r, g, b = colorsys.hsv_to_rgb((int(hue) & 0xFF) / 255.0, max(0.0, min(1.0, int(sat) / 255.0)), 1.0)
    return (int(round(r * 255)) << 16) | (int(round(g * 255)) << 8) | int(round(b * 255))


def _parse_rgb24(val: Any) -> int | None:
    if val is None:
        return None
    if isinstance(val, int):
        return val & 0xFFFFFF
    if isinstance(val, str):
        s = val.strip().lower()
        if s.startswith("#"):
            return int(s[1:], 16) & 0xFFFFFF
        if s.startswith("0x"):
            return int(s, 16) & 0xFFFFFF
    return None


class ViaDevice:
    """Synchronous VIA v12 Raw HID client for one-shot commands (flash, dump, backup, led)."""

    def __init__(self) -> None:
        self.iokit, self.cf = _load_iokit()
        self.runloop_mode = ctypes.c_void_p.in_dll(self.cf, "kCFRunLoopDefaultMode")
        self._cb_type = ctypes.CFUNCTYPE(
            None, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int,
            ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint8), ctypes.c_long,
        )
        self.iokit.IOHIDDeviceRegisterInputReportCallback.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint8), ctypes.c_long, self._cb_type, ctypes.c_void_p
        ]
        self.mgr = None
        self.dev = None
        self.received: list[bytes] = []
        self._in_buf = (ctypes.c_uint8 * 32)()
        self._cb = None

    def __enter__(self) -> "ViaDevice":
        self.mgr = self.iokit.IOHIDManagerCreate(None, 0)
        self.iokit.IOHIDManagerSetDeviceMatching(self.mgr, None)
        self.iokit.IOHIDManagerOpen(self.mgr, 0)
        dev_set = self.iokit.IOHIDManagerCopyDevices(self.mgr)
        if not dev_set:
            raise RuntimeError("No HID devices accessible (check USB connection or permissions).")
        count = self.cf.CFSetGetCount(dev_set)
        arr = (ctypes.c_void_p * count)()
        self.cf.CFSetGetValues(dev_set, arr)
        for i in range(count):
            d = arr[i]
            if (
                _get_int_prop(self.iokit, self.cf, d, "VendorID") == VID
                and _get_int_prop(self.iokit, self.cf, d, "ProductID") == PID
                and _get_int_prop(self.iokit, self.cf, d, "PrimaryUsagePage") == RAW_USAGE_PAGE
                and _get_int_prop(self.iokit, self.cf, d, "PrimaryUsage") == RAW_USAGE
            ):
                self.dev = d
                break
        if not self.dev:
            raise RuntimeError("Work Louder Creator Micro (574c:e6e3) VIA Raw HID interface not found.")
        rc = self.iokit.IOHIDDeviceOpen(self.dev, 0)
        if rc != 0:
            raise RuntimeError(f"Failed to open VIA Raw HID interface: 0x{rc & 0xffffffff:08x}")

        def on_report(_ctx, _res, _sender, _rtype, _rid, report, length):
            self.received.append(bytes(report[:length]))

        self._cb = self._cb_type(on_report)
        self.iokit.IOHIDDeviceScheduleWithRunLoop(self.dev, self.cf.CFRunLoopGetCurrent(), self.runloop_mode)
        self.iokit.IOHIDDeviceRegisterInputReportCallback(self.dev, self._in_buf, 32, self._cb, None)
        return self

    def __exit__(self, *args: Any) -> None:
        if self.dev:
            self.iokit.IOHIDDeviceClose(self.dev, 0)
        if self.mgr:
            self.iokit.IOHIDManagerClose(self.mgr, 0)

    def cmd(self, payload: list[int], expect_reply: bool = True) -> bytes:
        self.received.clear()
        out = (ctypes.c_uint8 * 32)(*([0] * 32))
        for i, b in enumerate(payload):
            out[i] = b & 0xFF
        sr = self.iokit.IOHIDDeviceSetReport(self.dev, 1, 0, out, 32)
        if sr != 0:
            raise RuntimeError(f"IOHIDDeviceSetReport failed: 0x{sr & 0xffffffff:08x}")
        if not expect_reply:
            return b""
        self.cf.CFRunLoopRunInMode(self.runloop_mode, 0.25, True)
        if not self.received:
            raise TimeoutError(f"No VIA response for command 0x{payload[0]:02x}")
        return self.received[0]

    def get_protocol_version(self) -> int:
        r = self.cmd([ID_GET_PROTOCOL_VERSION])
        return (r[1] << 8) | r[2]

    def get_layer_count(self) -> int:
        return self.cmd([ID_DYNAMIC_KEYMAP_GET_LAYER_COUNT])[1]

    def get_macro_info(self) -> tuple[int, int]:
        cnt = self.cmd([ID_DYNAMIC_KEYMAP_MACRO_GET_COUNT])[1]
        sz_r = self.cmd([ID_DYNAMIC_KEYMAP_MACRO_GET_BUFFER_SIZE])
        sz = (sz_r[1] << 8) | sz_r[2]
        return cnt, sz

    def get_macro_buffer(self) -> bytes:
        _, total = self.get_macro_info()
        buf = bytearray()
        offset = 0
        while offset < total:
            chunk = min(28, total - offset)
            r = self.cmd([ID_DYNAMIC_KEYMAP_MACRO_GET_BUFFER, (offset >> 8) & 0xFF, offset & 0xFF, chunk])
            buf.extend(r[4 : 4 + chunk])
            offset += chunk
        return bytes(buf)

    def set_macro_buffer(self, data: bytes) -> None:
        _, total = self.get_macro_info()
        if len(data) > total:
            raise ValueError(f"Macro buffer too large: {len(data)} > {total}")
        padded = data + b"\x00" * (total - len(data))
        offset = 0
        while offset < total:
            chunk = min(28, total - offset)
            self.cmd([
                ID_DYNAMIC_KEYMAP_MACRO_SET_BUFFER,
                (offset >> 8) & 0xFF,
                offset & 0xFF,
                chunk,
                *padded[offset : offset + chunk],
            ])
            offset += chunk

    def get_keycode(self, layer: int, row: int, col: int) -> int:
        r = self.cmd([ID_DYNAMIC_KEYMAP_GET_KEYCODE, layer, row, col])
        return (r[4] << 8) | r[5]

    def set_keycode(self, layer: int, row: int, col: int, keycode: int) -> None:
        self.cmd([ID_DYNAMIC_KEYMAP_SET_KEYCODE, layer, row, col, (keycode >> 8) & 0xFF, keycode & 0xFF])

    def get_encoder(self, layer: int, enc: int, clockwise: bool) -> int:
        r = self.cmd([ID_DYNAMIC_KEYMAP_GET_ENCODER, layer, enc, 1 if clockwise else 0])
        return (r[4] << 8) | r[5]

    def set_encoder(self, layer: int, enc: int, clockwise: bool, keycode: int) -> None:
        self.cmd([
            ID_DYNAMIC_KEYMAP_SET_ENCODER, layer, enc, 1 if clockwise else 0,
            (keycode >> 8) & 0xFF, keycode & 0xFF,
        ])

    def set_underglow(self, hue: int | None = None, sat: int | None = None,
                      brightness: int | None = None, effect: int | None = None) -> None:
        """Update diffuse underglow LED in RAM (instant, zero EEPROM wear)."""
        if effect is not None:
            self.cmd([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_EFFECT, int(effect) & 0xFF], expect_reply=False)
        if brightness is not None:
            self.cmd([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_BRIGHTNESS, max(0, min(255, int(brightness)))], expect_reply=False)
        if hue is not None and sat is not None:
            self.cmd([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_COLOR, int(hue) & 0xFF, int(sat) & 0xFF], expect_reply=False)

    def flash_terrain_layers(self, layers: tuple[int, ...] | None = None) -> None:
        """Flash canonical 1-to-1 physical control keycodes to all layers so JSON configs always work."""
        target_layers = layers if layers is not None else tuple(range(self.get_layer_count()))
        for layer in target_layers:
            for ctrl, (kind, loc, kc, _, _, _) in TERRAIN_HARDWARE_MAP.items():
                if kind == "key":
                    r, c = loc
                    self.set_keycode(layer, r, c, kc)
                elif kind == "enc":
                    enc, cw = loc
                    self.set_encoder(layer, enc, bool(cw), kc)

    def export_state(self) -> dict[str, Any]:
        layers = self.get_layer_count()
        macro_count, macro_buf_size = self.get_macro_info()
        macro_buf = self.get_macro_buffer()
        state: dict[str, Any] = {
            "device": "Work Louder Creator Micro",
            "vid": f"0x{VID:04x}",
            "pid": f"0x{PID:04x}",
            "via_protocol": self.get_protocol_version(),
            "layer_count": layers,
            "macro_count": macro_count,
            "macro_buffer_size": macro_buf_size,
            "macro_buffer_hex": macro_buf.hex(),
            "layers": [],
        }
        for l in range(layers):
            matrix = [[self.get_keycode(l, r, c) for c in range(COLS)] for r in range(ROWS)]
            encs = [
                {"ccw": self.get_encoder(l, e, False), "cw": self.get_encoder(l, e, True)}
                for e in range(ENCODERS)
            ]
            state["layers"].append({"matrix": matrix, "encoders": encs})
        return state

    def import_state(self, state: dict[str, Any]) -> None:
        for l, ldata in enumerate(state["layers"]):
            for r, row in enumerate(ldata["matrix"]):
                for c, kc in enumerate(row):
                    val = parse_keycode(kc) if isinstance(kc, str) else int(kc)
                    self.set_keycode(l, r, c, val)
            for e, edata in enumerate(ldata.get("encoders", [])):
                for direction, cw in (("ccw", False), ("cw", True)):
                    if direction in edata:
                        val = parse_keycode(edata[direction]) if isinstance(edata[direction], str) else int(edata[direction])
                        self.set_encoder(l, e, cw, val)
        if "macro_buffer_hex" in state:
            self.set_macro_buffer(bytes.fromhex(state["macro_buffer_hex"]))


# ==================== Long-running Hot-Plug HID Listener ====================

def _emit(obj: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()


class PadBridge:
    """
    Hot-plug aware macOS IOKit listener for Work Louder macropads:
      - Gen 1 (Creator Micro / Figma, VID 0x574C / PID 0xE6E3): Boot Keyboard HID + VIA Raw HID LEDs
      - Gen 2 (Creator Micro 2, VID 0x303A / PID 0x8298|0x8297): Vendor Raw HID JSON-RPC (0xFF00:1)
        for zero-keystroke press/release events (v.oai.hid) + per-key & ambient RGB (v.oai.thstatus/rgbcfg).
    Emits decoded control IDs as NDJSON on stdout and accepts LED commands on stdin.
    """

    def __init__(self) -> None:
        self.io, self.cf = _load_iokit()
        self.runloop = self.cf.CFRunLoopGetCurrent()
        self.runloop_mode = ctypes.c_void_p.in_dll(self.cf, "kCFRunLoopDefaultMode")

        self.io.IOHIDCheckAccess.argtypes = [ctypes.c_uint32]
        self.io.IOHIDCheckAccess.restype = ctypes.c_uint32

        self._dev_cb_type = ctypes.CFUNCTYPE(None, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
        self._rep_cb_type = ctypes.CFUNCTYPE(
            None, ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_int,
            ctypes.c_uint32, ctypes.POINTER(ctypes.c_uint8), ctypes.c_long,
        )

        self.io.IOHIDManagerRegisterDeviceMatchingCallback.argtypes = [ctypes.c_void_p, self._dev_cb_type, ctypes.c_void_p]
        self.io.IOHIDManagerRegisterDeviceRemovalCallback.argtypes = [ctypes.c_void_p, self._dev_cb_type, ctypes.c_void_p]
        self.io.IOHIDDeviceRegisterInputReportCallback.argtypes = [
            ctypes.c_void_p, ctypes.POINTER(ctypes.c_uint8), ctypes.c_long, self._rep_cb_type, ctypes.c_void_p
        ]

        self.mgr = None
        # Gen 1 state
        self.kbd_dev: ctypes.c_void_p | None = None
        self.kbd_buf = (ctypes.c_uint8 * 64)()
        self.prev_keys: set[int] = set()
        self.held_usage_to_ctrl: dict[int, str] = {}
        self.via_dev: ctypes.c_void_p | None = None
        self.seized = False
        # CM2 state
        self.cm2_dev: ctypes.c_void_p | None = None
        self.cm2_buf = (ctypes.c_uint8 * 64)()
        self.cm2_accum = ""
        self.cm2_held: list[str] = []
        self.cm2_rpc_id = 1
        self.cm2_fw: str | None = None
        self.cm2_battery: int | None = None

        self.running = True
        self._last_status: dict[str, Any] | None = None

        self._on_match_cb = self._dev_cb_type(self._on_match)
        self._on_remove_cb = self._dev_cb_type(self._on_remove)
        self._on_report_cb = self._rep_cb_type(self._on_report)
        self._on_cm2_report_cb = self._rep_cb_type(self._on_cm2_report)

    def _has_input_monitoring(self) -> bool:
        try:
            # kIOHIDRequestTypeListenEvent = 1; kIOHIDAccessTypeGranted = 0
            return self.io.IOHIDCheckAccess(1) == 0
        except Exception:
            return True

    def _emit_status(self, force: bool = False) -> None:
        has_im = self._has_input_monitoring()
        if self.cm2_dev is not None:
            model: str | None = "cm2"
            connected = True
            kbd_open = has_im
            seized = has_im
            led_capable = True
            per_key_rgb = True
        elif self.kbd_dev is not None or self.via_dev is not None:
            model = "gen1"
            connected = True
            kbd_open = self.kbd_dev is not None and has_im
            seized = bool(self.seized and kbd_open)
            led_capable = self.via_dev is not None
            per_key_rgb = False
        else:
            model = None
            connected = False
            kbd_open = False
            seized = False
            led_capable = False
            per_key_rgb = False

        st: dict[str, Any] = {
            "type": "status",
            "connected": connected,
            "model": model,
            "kbdOpen": kbd_open,
            "seized": seized,
            "via": self.via_dev is not None,
            "ledCapable": led_capable,
            "perKeyRgb": per_key_rgb,
            "needsInputMonitoring": not has_im,
        }
        if model == "cm2":
            if self.cm2_fw:
                st["firmware"] = self.cm2_fw
            if self.cm2_battery is not None:
                st["battery"] = self.cm2_battery
        if force or st != self._last_status:
            self._last_status = st
            _emit(st)

    def _cm2_send_rpc(self, method: str, params: Any = None) -> int:
        if not self.cm2_dev:
            return 0
        req_id = self.cm2_rpc_id
        self.cm2_rpc_id = (self.cm2_rpc_id % 990) + 1
        payload = json.dumps({"method": method, "params": params, "id": req_id}, separators=(",", ":")).encode("utf-8")
        for off in range(0, len(payload), CM2_CHUNK):
            chunk = payload[off : off + CM2_CHUNK]
            out = (ctypes.c_uint8 * 64)(*([0] * 64))
            out[0] = CM2_REPORT_ID
            out[1] = CM2_CH_RPC
            out[2] = len(chunk)
            for idx, b in enumerate(chunk):
                out[3 + idx] = b
            self.io.IOHIDDeviceSetReport(self.cm2_dev, 1, CM2_REPORT_ID, out, 64)
        return req_id

    def _on_match(self, _ctx, _res, _sender, dev) -> None:
        vid = _get_int_prop(self.io, self.cf, dev, "VendorID")
        pid = _get_int_prop(self.io, self.cf, dev, "ProductID")

        # Creator Micro 2 (ESP32-S3, vendor JSON-RPC collection 0xFF00:1)
        if vid == CM2_VID and pid in CM2_PIDS:
            if _has_usage_pair(self.io, self.cf, dev, CM2_VENDOR_UP, CM2_VENDOR_U):
                if self.cm2_dev is None and self.io.IOHIDDeviceOpen(dev, 0) == 0:
                    self.cm2_dev = dev
                    self.cm2_accum = ""
                    self.cm2_held.clear()
                    self.cm2_fw = None
                    self.cm2_battery = None
                    self.io.IOHIDDeviceScheduleWithRunLoop(dev, self.runloop, self.runloop_mode)
                    self.io.IOHIDDeviceRegisterInputReportCallback(dev, self.cm2_buf, 64, self._on_cm2_report_cb, None)
                    self._cm2_send_rpc("device.status", None)
                self._emit_status()
            return

        if vid != VID or pid != PID:
            return
        up = _get_int_prop(self.io, self.cf, dev, "PrimaryUsagePage")
        u = _get_int_prop(self.io, self.cf, dev, "PrimaryUsage")

        if up == RAW_USAGE_PAGE and u == RAW_USAGE:
            if self.io.IOHIDDeviceOpen(dev, 0) == 0:
                self.via_dev = dev
            self._emit_status()
            return

        if up == KBD_USAGE_PAGE and u == KBD_USAGE:
            # Try exclusive seize first (works if privileged); otherwise open shared (works globally with Input Monitoring)
            rc = self.io.IOHIDDeviceOpen(dev, 1)
            seized = rc == 0
            if not seized:
                rc = self.io.IOHIDDeviceOpen(dev, 0)
            if rc == 0:
                self.kbd_dev = dev
                self.seized = seized
                self.prev_keys.clear()
                self.held_usage_to_ctrl.clear()
                self.io.IOHIDDeviceScheduleWithRunLoop(dev, self.runloop, self.runloop_mode)
                self.io.IOHIDDeviceRegisterInputReportCallback(dev, self.kbd_buf, 64, self._on_report_cb, None)
            self._emit_status()

    def _on_remove(self, _ctx, _res, _sender, dev) -> None:
        dev_id = int(dev)
        if self.cm2_dev and int(self.cm2_dev) == dev_id:
            self.cm2_dev = None
            self.cm2_accum = ""
            self.cm2_held.clear()
            self.cm2_fw = None
            self.cm2_battery = None
            self._emit_status()
        if self.via_dev and int(self.via_dev) == dev_id:
            self.via_dev = None
            self._emit_status()
        if self.kbd_dev and int(self.kbd_dev) == dev_id:
            self.kbd_dev = None
            self.seized = False
            self.prev_keys.clear()
            self.held_usage_to_ctrl.clear()
            self._emit_status()

    def _on_cm2_report(self, _ctx, _res, _sender, _rtype, rid, report, length) -> None:
        if length < 3:
            return
        data = bytes(report[:length])
        if rid != CM2_REPORT_ID and data[0] != CM2_REPORT_ID:
            return
        off = 1 if data[0] == CM2_REPORT_ID else 0
        if len(data) < off + 2:
            return
        ch, n = data[off], data[off + 1]
        if ch != CM2_CH_RPC or n > CM2_CHUNK or off + 2 + n > len(data):
            return
        self.cm2_accum += data[off + 2 : off + 2 + n].decode("utf-8", errors="replace")
        objs, self.cm2_accum = _drain_json(self.cm2_accum)
        for obj in objs:
            # Handle device.status response (firmware + battery metadata)
            if obj.get("method") == "device.status" and isinstance(obj.get("result"), dict):
                res = obj["result"]
                if res.get("version"):
                    self.cm2_fw = str(res["version"])
                if isinstance(res.get("battery"), (int, float)):
                    self.cm2_battery = int(res["battery"])
                self._emit_status()
                continue
            # Handle device-pushed notifications (envelope uses m/p)
            method = obj.get("m") if "m" in obj else obj.get("method")
            params = obj.get("p") if "m" in obj else obj.get("params")
            if method != "v.oai.hid" or not isinstance(params, dict):
                continue
            k = str(params.get("k") or "")
            act = params.get("act")
            ctrl = CM2_AG_TO_CONTROL.get(k)
            if not ctrl:
                continue
            if act == 0:
                if ctrl in self.cm2_held:
                    self.cm2_held.remove(ctrl)
                continue
            if act == 1:
                held = [c for c in self.cm2_held if c != ctrl]
                if ctrl in CM2_HOLDABLE and ctrl not in self.cm2_held:
                    self.cm2_held.append(ctrl)
                ev: dict[str, Any] = {"type": "control", "control": ctrl, "ts": int(time.time() * 1000)}
                if held:
                    ev["held"] = held
                _emit(ev)

    def _on_report(self, _ctx, _res, _sender, _rtype, _rid, report, length) -> None:
        if length < 3:
            return
        data = bytes(report[:length])
        # Standard 8-byte USB Boot Keyboard report: [mod_byte, reserved, k0..k5]
        mods = data[0]
        keys = {k for k in data[2:min(length, 8)] if k != 0}
        released = self.prev_keys - keys
        for u in released:
            self.held_usage_to_ctrl.pop(u, None)
        new_keys = keys - self.prev_keys
        self.prev_keys = keys
        if not new_keys:
            return
        has_ctrl = bool(mods & 0x11)   # LCtrl (0x01) or RCtrl (0x10)
        has_shift = bool(mods & 0x22)  # LShift (0x02) or RShift (0x20)
        for usage in sorted(new_keys):
            ctrl = HID_TO_CONTROL.get((usage, has_ctrl, has_shift))
            if ctrl:
                held = [c for u, c in self.held_usage_to_ctrl.items() if u != usage]
                self.held_usage_to_ctrl[usage] = ctrl
                ev: dict[str, Any] = {"type": "control", "control": ctrl, "ts": int(time.time() * 1000)}
                if held:
                    ev["held"] = held
                _emit(ev)

    def _set_led(self, msg: dict[str, Any]) -> None:
        if self.cm2_dev:
            # Ambient underglow: explicit CM2 ambient params or fallback from QMK hue/sat/brightness/effect
            rgb = _parse_rgb24(msg.get("ambientRgb"))
            if rgb is None and msg.get("hue") is not None and msg.get("sat") is not None:
                rgb = _qmk_hsv_to_rgb24(int(msg["hue"]), int(msg["sat"]))
            if rgb is not None:
                if msg.get("ambientBrightness") is not None:
                    bri = max(0.0, min(1.0, float(msg["ambientBrightness"])))
                else:
                    bri = max(0.0, min(1.0, int(msg.get("brightness", 110)) / 255.0))
                if msg.get("ambientEffect") is not None:
                    cm2_eff = int(msg["ambientEffect"])
                else:
                    eff_in = int(msg.get("effect", 1))
                    # Map QMK effect (0=off, 1=solid, 2=breathing) -> CM2 effect (0=off, 1=solid, 4=breathing)
                    cm2_eff = 0 if eff_in == 0 else (4 if eff_in == 2 else 1)
                spd = max(0.0, min(1.0, float(msg.get("ambientSpeed", 0.5))))
                mag = max(0.0, min(1.0, float(msg.get("ambientMagic", 1.0))))
                self._cm2_send_rpc("v.oai.rgbcfg", {
                    "keys": {"e": 0, "b": 0, "s": 0.5, "m": 1, "c": 0},
                    "ambient": {"e": cm2_eff, "b": round(bri, 3), "s": round(spd, 3), "m": round(mag, 3), "c": rgb},
                })
            # Per-key RGB list (13 keys, 0-indexed)
            keys = msg.get("keys")
            if isinstance(keys, list) and keys:
                threads = []
                for item in keys:
                    if not isinstance(item, dict) or "id" not in item:
                        continue
                    c = _parse_rgb24(item.get("c"))
                    e = int(item.get("e", 1 if c is not None else 0))
                    b = float(item.get("b", 0.55 if e else 0.0))
                    threads.append({
                        "id": int(item["id"]),
                        "c": c if c is not None else 0,
                        "b": round(max(0.0, min(1.0, b)), 3),
                        "e": e,
                        "s": float(item.get("s", 0.5)),
                    })
                if threads:
                    self._cm2_send_rpc("v.oai.thstatus", threads)
            return

        if not self.via_dev:
            return
        def send_raw(payload: list[int]) -> None:
            out = (ctypes.c_uint8 * 32)(*([0] * 32))
            for i, b in enumerate(payload):
                out[i] = b & 0xFF
            self.io.IOHIDDeviceSetReport(self.via_dev, 1, 0, out, 32)

        if "effect" in msg and msg["effect"] is not None:
            send_raw([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_EFFECT, int(msg["effect"]) & 0xFF])
        if "brightness" in msg and msg["brightness"] is not None:
            send_raw([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_BRIGHTNESS, max(0, min(255, int(msg["brightness"])))])
        if "hue" in msg and "sat" in msg and msg["hue"] is not None and msg["sat"] is not None:
            send_raw([ID_CUSTOM_SET_VALUE, CH_RGBLIGHT, RGBLIGHT_COLOR, int(msg["hue"]) & 0xFF, int(msg["sat"]) & 0xFF])

    def _poll_stdin(self) -> None:
        try:
            r, _, _ = select.select([sys.stdin], [], [], 0)
        except Exception:
            return
        if not r:
            return
        line = sys.stdin.readline()
        if not line:
            # Parent closed stdin -> exit cleanly
            self.running = False
            return
        line = line.strip()
        if not line:
            return
        try:
            msg = json.loads(line)
        except Exception:
            return
        if msg.get("type") == "led":
            self._set_led(msg)
        elif msg.get("type") == "ping":
            self._emit_status(force=True)

    def run(self) -> None:
        def _stop(_sig, _frame):
            self.running = False

        signal.signal(signal.SIGTERM, _stop)
        signal.signal(signal.SIGINT, _stop)

        self.mgr = self.io.IOHIDManagerCreate(None, 0)
        self.io.IOHIDManagerSetDeviceMatching(self.mgr, None)
        self.io.IOHIDManagerRegisterDeviceMatchingCallback(self.mgr, self._on_match_cb, None)
        self.io.IOHIDManagerRegisterDeviceRemovalCallback(self.mgr, self._on_remove_cb, None)
        self.io.IOHIDManagerScheduleWithRunLoop(self.mgr, self.runloop, self.runloop_mode)
        self.io.IOHIDManagerOpen(self.mgr, 0)

        # Drain initial device-matching events before emitting initial status
        self.cf.CFRunLoopRunInMode(self.runloop_mode, 0.05, False)
        self._emit_status(force=True)

        while self.running:
            self.cf.CFRunLoopRunInMode(self.runloop_mode, 0.05, False)
            self._poll_stdin()

        if self.cm2_dev:
            self.io.IOHIDDeviceClose(self.cm2_dev, 0)
        if self.kbd_dev:
            self.io.IOHIDDeviceClose(self.kbd_dev, 0)
        if self.via_dev:
            self.io.IOHIDDeviceClose(self.via_dev, 0)
        if self.mgr:
            self.io.IOHIDManagerClose(self.mgr, 0)


# ==================== Config Management Helpers ====================

def list_configs() -> tuple[str, list[str]]:
    active = ""
    if ACTIVE_CONFIG_FILE.exists():
        try:
            active = json.loads(ACTIVE_CONFIG_FILE.read_text()).get("active", "")
        except Exception:
            pass
    names = sorted(p.stem for p in CONFIGS_DIR.glob("*.json")) if CONFIGS_DIR.exists() else []
    return active, names


def use_config(name: str) -> Path:
    target = CONFIGS_DIR / f"{name}.json"
    if not target.exists():
        raise FileNotFoundError(f"Config '{name}' not found in {CONFIGS_DIR}")
    # Validate JSON before switching
    json.loads(target.read_text())
    ACTIVE_CONFIG_FILE.write_text(json.dumps({"active": name}, indent=2) + "\n")
    return target


def main() -> None:
    parser = argparse.ArgumentParser(description="Work Louder Creator Micro controller & Terrain HID bridge")
    sub = parser.add_subparsers(dest="action", required=True)

    sub.add_parser("listen", help="Run hot-plug exclusive HID bridge (NDJSON stdin/stdout)")
    sub.add_parser("status", help="Show device & VIA status")
    sub.add_parser("dump", help="Pretty-print all layers and encoders from pad EEPROM")
    sub.add_parser("flash-terrain", help="Flash Layer 0 with canonical Terrain control keycodes")
    sub.add_parser("restore-stock", help="Restore stock Figma layout from macropad/backups/stock_figma_backup.json")
    sub.add_parser("verify-rw", help="Non-destructive EEPROM read/write check")

    sub.add_parser("list", help="List saved layout configs in macropad/configs/")
    p_use = sub.add_parser("use", help="Switch active layout config (hot-reloads Terrain immediately)")
    p_use.add_argument("name", help="Config name (without .json)")
    p_show = sub.add_parser("show", help="Show active (or named) layout config")
    p_show.add_argument("name", nargs="?", help="Optional config name")

    p_led = sub.add_parser("led", help="Set diffuse underglow RGB LED (hue 0-255, sat 0-255, brightness 0-255)")
    p_led.add_argument("hue", type=int)
    p_led.add_argument("sat", type=int)
    p_led.add_argument("--brightness", type=int, default=120)
    p_led.add_argument("--effect", type=int, default=1, help="1=static, 2=breathing, 0=off")

    p_bk = sub.add_parser("backup", help="Backup current onboard keymap/encoders/macros to JSON")
    p_bk.add_argument("path", type=Path)

    p_rs = sub.add_parser("restore", help="Restore keymap/encoders/macros from JSON")
    p_rs.add_argument("path", type=Path)

    p_sk = sub.add_parser("set-key", help="Set a single key in EEPROM")
    p_sk.add_argument("layer", type=int)
    p_sk.add_argument("row", type=int)
    p_sk.add_argument("col", type=int)
    p_sk.add_argument("keycode", type=str)

    p_se = sub.add_parser("set-encoder", help="Set an encoder direction (ccw/cw) in EEPROM")
    p_se.add_argument("layer", type=int)
    p_se.add_argument("encoder", type=int, choices=[0, 1])
    p_se.add_argument("direction", choices=["ccw", "cw"])
    p_se.add_argument("keycode", type=str)

    args = parser.parse_args()

    # Non-hardware commands
    if args.action == "listen":
        PadBridge().run()
        return
    if args.action == "list":
        active, names = list_configs()
        for n in names:
            mark = "* " if n == active else "  "
            print(f"{mark}{n}")
        return
    if args.action == "use":
        p = use_config(args.name)
        print(f"Active layout -> {args.name} ({p})")
        return
    if args.action == "show":
        active, _ = list_configs()
        name = args.name or active
        p = CONFIGS_DIR / f"{name}.json"
        if not p.exists():
            raise SystemExit(f"Config '{name}' not found at {p}")
        cfg = json.loads(p.read_text())
        print(f"Layout: {cfg.get('name', name)} — {cfg.get('description', '')}")
        for ctrl, b in (cfg.get("bindings") or {}).items():
            if not b:
                print(f"  {ctrl:<9} -> (unmapped)")
            else:
                lbl = b.get("label") or b.get("action")
                extra = " [focus window]" if b.get("focusWindow") else ""
                print(f"  {ctrl:<9} -> {b.get('action')} ({lbl}){extra}")
        return

    # Hardware commands via VIA Raw HID
    with ViaDevice() as dev:
        if args.action == "status":
            ver = dev.get_protocol_version()
            layers = dev.get_layer_count()
            m_cnt, m_sz = dev.get_macro_info()
            print(f"Connected: Work Louder Creator Micro (VID=0x{VID:04x}, PID=0x{PID:04x})")
            print(f"VIA Protocol: v{ver} (0x{ver:04x}) | Layers: {layers} | Macros: {m_cnt} ({m_sz} B)")
        elif args.action == "dump":
            state = dev.export_state()
            print(f"VIA v{state['via_protocol']} | {state['layer_count']} layers | "
                  f"{state['macro_count']} macro slots ({state['macro_buffer_size']} B)")
            for l, ldata in enumerate(state["layers"]):
                print(f"\n=== Layer {l} ===")
                for r, row in enumerate(ldata["matrix"]):
                    print(f"  Row {r}: " + " | ".join(f"{decode_keycode(kc):>12}" for kc in row))
                e0, e1 = ldata["encoders"]
                print(f"  Dial L (e0): CCW={decode_keycode(e0['ccw'])} / CW={decode_keycode(e0['cw'])} / Click={decode_keycode(ldata['matrix'][0][0])}")
                print(f"  Dial R (e1): CCW={decode_keycode(e1['ccw'])} / CW={decode_keycode(e1['cw'])} / Click={decode_keycode(ldata['matrix'][0][3])}")
        elif args.action == "flash-terrain":
            if not STOCK_BACKUP_FILE.exists():
                STOCK_BACKUP_FILE.parent.mkdir(parents=True, exist_ok=True)
                STOCK_BACKUP_FILE.write_text(json.dumps(dev.export_state(), indent=2) + "\n")
                print(f"Backed up existing layout to {STOCK_BACKUP_FILE}")
            dev.flash_terrain_layers()
            print("Flashed all 4 layers with canonical Terrain keycodes (K1-K12 + D1/D2).")
            print("From now on, layout changes hot-reload from macropad/configs/*.json with no reflashing!")
        elif args.action == "restore-stock":
            if not STOCK_BACKUP_FILE.exists():
                raise SystemExit(f"Stock backup not found: {STOCK_BACKUP_FILE}")
            dev.import_state(json.loads(STOCK_BACKUP_FILE.read_text()))
            print(f"Restored stock Figma layout from {STOCK_BACKUP_FILE}")
        elif args.action == "led":
            dev.set_underglow(hue=args.hue, sat=args.sat, brightness=args.brightness, effect=args.effect)
            print(f"Underglow updated: hue={args.hue} sat={args.sat} brightness={args.brightness} effect={args.effect}")
        elif args.action == "backup":
            state = dev.export_state()
            args.path.write_text(json.dumps(state, indent=2) + "\n")
            print(f"Saved backup to {args.path}")
        elif args.action == "restore":
            dev.import_state(json.loads(args.path.read_text()))
            print(f"Restored layout from {args.path}")
        elif args.action == "set-key":
            kc = parse_keycode(args.keycode)
            dev.set_keycode(args.layer, args.row, args.col, kc)
            rb = dev.get_keycode(args.layer, args.row, args.col)
            print(f"Set L{args.layer} ({args.row},{args.col}) -> 0x{rb:04x} ({decode_keycode(rb)})")
        elif args.action == "set-encoder":
            kc = parse_keycode(args.keycode)
            cw = args.direction == "cw"
            dev.set_encoder(args.layer, args.encoder, cw, kc)
            rb = dev.get_encoder(args.layer, args.encoder, cw)
            print(f"Set L{args.layer} enc{args.encoder} {args.direction} -> 0x{rb:04x} ({decode_keycode(rb)})")
        elif args.action == "verify-rw":
            orig = dev.get_keycode(0, 0, 3)
            dev.set_keycode(0, 0, 3, orig)
            after = dev.get_keycode(0, 0, 3)
            assert orig == after, f"Mismatch: {orig:#x} != {after:#x}"
            print(f"Read/Write EEPROM verification PASSED (slot L0 (0,3) stayed 0x{after:04x})")


if __name__ == "__main__":
    main()

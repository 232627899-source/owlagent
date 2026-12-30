# -*- coding: utf-8 -*-
"""macOS 输入法查询 / 切换的小工具，只当**独立子进程**跑（系统要求这组接口在主线程调，在引擎里直接调会崩整个进程）。

用法：python desktop_mac_tis.py current        → 打印「ime 标识」或「layout 标识」
      python desktop_mac_tis.py ascii          → 切到系统自带的英文键盘，成功打印 ok
      python desktop_mac_tis.py select <标识>  → 切回指定输入法，成功打印 ok
"""
import ctypes as C
import sys

_P = C.c_void_p


def main(argv) -> int:
    hi = C.CDLL("/System/Library/Frameworks/Carbon.framework/Carbon")
    cf = C.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    for fn, res, args in ((hi.TISCopyCurrentKeyboardInputSource, _P, []), (hi.TISGetInputSourceProperty, _P, [_P, _P]),
                          (hi.TISCopyCurrentASCIICapableKeyboardLayoutInputSource, _P, []),
                          (hi.TISSelectInputSource, C.c_int32, [_P]), (hi.TISCreateInputSourceList, _P, [_P, C.c_bool]),
                          (cf.CFStringGetCString, C.c_bool, [_P, C.c_char_p, C.c_long, C.c_uint32]),
                          (cf.CFArrayGetCount, C.c_long, [_P]), (cf.CFArrayGetValueAtIndex, _P, [_P, C.c_long])):
        fn.restype, fn.argtypes = res, args

    def prop(src, name):
        ref = hi.TISGetInputSourceProperty(src, _P.in_dll(hi, name))
        buf = C.create_string_buffer(512)
        return buf.value.decode("utf-8", "replace") if ref and cf.CFStringGetCString(ref, buf, 512, 0x08000100) else ""

    cmd = argv[1] if len(argv) > 1 else ""
    if cmd == "current":
        src = hi.TISCopyCurrentKeyboardInputSource()
        if not src:
            return 1
        kind = prop(src, "kTISPropertyInputSourceType")
        print("%s %s" % ("layout" if kind == "TISTypeKeyboardLayout" else "ime", prop(src, "kTISPropertyInputSourceID")))
        return 0
    if cmd == "ascii":
        src = hi.TISCopyCurrentASCIICapableKeyboardLayoutInputSource()
        ok = bool(src) and hi.TISSelectInputSource(src) == 0
    elif cmd == "select" and len(argv) > 2:
        lst = hi.TISCreateInputSourceList(None, False)
        items = [cf.CFArrayGetValueAtIndex(lst, i) for i in range(cf.CFArrayGetCount(lst))] if lst else []
        ok = any(prop(s, "kTISPropertyInputSourceID") == argv[2] and hi.TISSelectInputSource(s) == 0 for s in items)
    else:
        return 2
    if ok:
        print("ok")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))

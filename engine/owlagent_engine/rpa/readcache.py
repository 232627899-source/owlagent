"""单次回放内复用已授权的 PDF 和音视频识读结果。每次查找之前都要重新验证路径。"""
from contextvars import ContextVar
from functools import wraps

_RECEIPTS = ContextVar("rpa_read_receipts", default=None)
_MAX_CHARS = 2_000_000


def scoped_reads(fn):
    @wraps(fn)
    def run(*args, **kwargs):
        token = _RECEIPTS.set({})
        try:
            return fn(*args, **kwargs)
        finally:
            _RECEIPTS.reset(token)
    return run


def reuse(key, read):
    """只保存本流程成功的有界文本。遇到变化或显式重读，由调用方绕过旧键。"""
    cache = _RECEIPTS.get()
    if cache is None:
        return read()
    if key in cache:
        return cache[key]
    answer = read()
    # 失败回执是带状态的 str 子类，不能缓存，否则会掩盖重试后的实际结果。
    if type(answer) is str and answer and len(answer) <= _MAX_CHARS:
        while cache and (len(cache) >= 64 or sum(map(len, cache.values())) + len(answer) > _MAX_CHARS):
            del cache[next(iter(cache))]
        cache[key] = answer
    return answer

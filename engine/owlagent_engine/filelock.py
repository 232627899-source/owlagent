"""跨进程的文件锁。拿着锁的进程一没（正常结束、报错、被强行结束），系统就自动放锁，不用自己记进程号。"""
import os


def try_lock(path):
    """去拿锁，不等。拿到了返回打开的文件：要一直留着它，关掉就是放锁。正被别处拿着就返回 None。
    文件打不开、所在的盘不支持文件锁，照原样抛 OSError，由调用方决定怎么办。"""
    ticket = open(path, "a+b")
    try:
        ticket.seek(0)
        if os.name == "nt":
            import msvcrt
            msvcrt.locking(ticket.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            import fcntl
            fcntl.flock(ticket.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except (PermissionError, BlockingIOError):
        ticket.close()
        return None
    except BaseException:
        ticket.close()
        raise
    return ticket

"""临时链接只在测试目录中创建。先清掉链接本身，再由用例清理目标目录。"""
import os
import stat
import unittest


def native_symlink(case, link, target):
    """只在 Windows 明确缺创建权限时返回 False，其他错误应使测试失败。"""
    try:
        link.symlink_to(target, target_is_directory=target.is_dir())
    except OSError as exc:
        if os.name == "nt" and getattr(exc, "winerror", None) == 1314:
            return False
        raise
    case.addCleanup(link.unlink)
    case.assertTrue(link.is_symlink())
    case.assertTrue(link.samefile(target))
    case.assertEqual(link.resolve(strict=True), target.resolve(strict=True))
    return True


def junction(case, link, target):
    """NTFS 目录联接只重定向目录。rmdir 只删除联接本身，不遍历其目标。"""
    if os.name != "nt":
        raise unittest.SkipTest("junction 是 Windows 形态")
    import _winapi

    case.assertTrue(target.is_dir())
    _winapi.CreateJunction(str(target), str(link))
    case.addCleanup(os.rmdir, link)
    case.assertEqual(link.lstat().st_reparse_tag, stat.IO_REPARSE_TAG_MOUNT_POINT)
    case.assertTrue(link.samefile(target))
    case.assertEqual(link.resolve(strict=True), target.resolve(strict=True))
    return link

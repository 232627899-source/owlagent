# -*- coding: utf-8 -*-
"""pdfminer 日志降噪（2026-08-30 真机日志审计收口：FontBBox 警告 7 天刷了 1863 条 WARN）。

根因：pdfminer.pdffont 对「字体描述符缺 FontBBox / FontBBox 非四浮点」的字体每次都 log.warning
（"Could not get FontBBox from font descriptor"）——CJK PDF 与部分工具产出的 PDF 里这种字体一页好几个，
经引擎 stderr → 后端把每行引擎 stderr 记成 WARN，真机日志被刷屏。pdfminer 自身对该情形**优雅降级**
（bbox 取 0,0,0,0、解析照常继续），不是错误信号：把 pdfminer logger 压到 ERROR 即从源头消噪。

绝不吞真错误：解析失败 pdfminer 照常抛异常（异常路径与日志级别无关），一个不漏。
调用点单一：cli.main 开头一次（进程级生效，覆盖全部 61 个子命令与常驻 chat-serve 的所有 PDF 链路：
附件抽取/文档提取/就地编辑/版面解析/OCR/翻译）。幂等：重复调用无副作用。
"""
import logging


def hush() -> None:
    """把 pdfminer 的 logger 压到 ERROR（只在级别上降噪，绝不动根日志配置、绝不吞异常）。"""
    logging.getLogger("pdfminer").setLevel(logging.ERROR)

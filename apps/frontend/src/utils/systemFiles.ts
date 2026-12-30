// 选文件夹时混进来的系统元数据：访达的 ._ 附属文件和 .DS_Store、压缩包里的 __MACOSX、Windows 的缩略图缓存。
// 不是用户的资料，传上去只会变成打不开的「文档」，还占文件数名额。

const pathOf = (f: { name: string; webkitRelativePath?: string }): string => (f.webkitRelativePath || f.name).replaceAll('\\', '/');

export function isSystemFile(f: { name: string; webkitRelativePath?: string }): boolean {
  return f.name.startsWith('._') || /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(f.name) || pathOf(f).split('/').includes('__MACOSX');
}

export function withoutSystemFiles<T extends { name: string; webkitRelativePath?: string }>(files: Iterable<T>): T[] {
  return Array.from(files).filter((f) => !isSystemFile(f));
}

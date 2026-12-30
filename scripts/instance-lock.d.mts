/** 同一档案只容许一位写入者。被占用时返回 null，成功后务必在 finally 调用释放函数。 */
export function tryInstanceLock(file: string): (() => void) | null;

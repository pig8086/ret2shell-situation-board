/** 极简 className 组合器：避免为了一个字符串拼接引入 clsx 依赖。 */
export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

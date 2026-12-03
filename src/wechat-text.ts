/**
 * 微信是纯文本客户端，不渲染 Markdown。
 * 模型回复里的 # 标题、** 加粗、反引号、列表符号、表格等，
 * 复制转发时会原样出现，所以在发送前统一清理成纯文本。
 */
export function toPlainText(input: string): string {
  let s = input.replace(/\r\n?/g, "\n");

  // 代码块围栏：去掉 ```lang 和结尾 ```，保留代码内容
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code: string) =>
    code.replace(/\n+$/, ""),
  );
  s = s.replace(/```/g, "");

  // 标题：# / ## / ### 标题 -> 标题
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "");

  // 加粗、斜体、删除线
  s = s.replace(/(\*\*\*)([^\n]+?)\1/g, "$2");
  s = s.replace(/(\*\*)([^\n]+?)\1/g, "$2");
  s = s.replace(/(?<![\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, "$1");
  s = s.replace(/~~([^\n]+?)~~/g, "$1");

  // 行内代码：`code` -> code
  s = s.replace(/`([^`\n]+)`/g, "$1");

  // 图片和链接
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1（$2）");

  // 引用
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, "");

  // 分隔线
  s = s.replace(/^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/gm, "");

  // 无序列表：去掉 - / * / + 符号，只留文字
  s = s.replace(/^[ \t]{0,3}[-*+][ \t]+/gm, "");

  // 表格：去掉分隔行，竖线换成空格
  s = s.replace(/^[ \t]*\|?[ \t:|-]+\|[ \t:|-]*[ \t]*\n?/gm, "");
  s = s.replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (_, row: string) =>
    row.split("|").map((cell) => cell.trim()).join("  "),
  );

  // 行尾空格和多余空行
  s = s.replace(/[ \t]+$/gm, "");
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/**
 * 微信纯文本清理单元测试。只做字符串断言，不读写文件。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { toPlainText } from "./wechat-text.js";

test("去掉标题、加粗、行内代码", () => {
  assert.equal(toPlainText("## 标题\n\n**加粗** 和 `code`"), "标题\n\n加粗 和 code");
});

test("无序列表去掉符号，保留普通数字列表", () => {
  assert.equal(toPlainText("- 第一项\n- 第二项"), "第一项\n第二项");
  assert.equal(toPlainText("1. 第一步\n2. 第二步"), "1. 第一步\n2. 第二步");
});

test("代码块只去围栏，保留代码内容", () => {
  assert.equal(
    toPlainText("```js\nconst a = 1;\nconsole.log(a);\n```"),
    "const a = 1;\nconsole.log(a);",
  );
});

test("表格转成空格分隔", () => {
  assert.equal(
    toPlainText("| 姓名 | 年龄 |\n| --- | --- |\n| 张三 | 18 |"),
    "姓名  年龄\n张三  18",
  );
});

test("链接保留文字和网址", () => {
  assert.equal(
    toPlainText("[官网](https://example.com)"),
    "官网（https://example.com）",
  );
});

test("斜体去掉星号，算式里的星号保持不动", () => {
  assert.equal(toPlainText("*斜体*"), "斜体");
  assert.equal(toPlainText("2 * 3 * 4"), "2 * 3 * 4");
});

test("下划线命名不被误伤", () => {
  assert.equal(toPlainText("foo_bar 和 __init__"), "foo_bar 和 __init__");
});

test("分隔线、引用、删除线清理", () => {
  assert.equal(toPlainText("---"), "");
  assert.equal(toPlainText("> 引用内容"), "引用内容");
  assert.equal(toPlainText("~~删除~~"), "删除");
});

test("纯文本原样返回", () => {
  const plain = "你好，这是一段普通回复。\n第二行。";
  assert.equal(toPlainText(plain), plain);
});

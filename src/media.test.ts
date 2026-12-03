/**
 * 微信文件收发的纯函数单元测试。
 * 不联网、不调用真实微信接口；临时文件放在系统临时目录（可用 BOT_TEST_TMP 覆盖）。
 */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WeixinMessage } from "weixin-ilink";
import {
  MediaError,
  aesEcbPaddedSize,
  buildAttachmentPrompt,
  buildLocalKnowledgePrompt,
  buildMediaItem,
  cleanupEmptyOutboxTurns,
  createOutboxTurn,
  decryptAesEcb,
  encryptAesEcb,
  extractAttachments,
  extractFinalTranscriptReply,
  formatSize,
  listOutboxFiles,
  mediaTypeForName,
  parseAesKey,
  removeOutboxTurnIfEmpty,
  sanitizeFileName,
  type DownloadedAttachment,
  type OutboxFile,
  type UploadResult,
  type UserWorkspace,
} from "./media.js";

const TEST_ROOT = process.env.BOT_TEST_TMP || os.tmpdir();
const tempDirs: string[] = [];

function tempDir(label: string): string {
  fs.mkdirSync(TEST_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TEST_ROOT, `bot-media-${label}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function fakeMessage(items: unknown[]): WeixinMessage {
  return { item_list: items } as unknown as WeixinMessage;
}

test("提取文件、图片、视频和未转写语音", () => {
  const attachments = extractAttachments(
    fakeMessage([
      {
        type: 4,
        file_item: {
          file_name: "报表.xlsx",
          file_size: "123",
          media: { encrypt_query_param: "p-file", aes_key: "key-file" },
        },
      },
      {
        type: 2,
        image_item: {
          aeskey: "00112233445566778899aabbccddeeff",
          media: { encrypt_query_param: "p-image" },
        },
      },
      {
        type: 3,
        voice_item: {
          text: "已经转写好的语音",
          media: { encrypt_query_param: "p-voice-text" },
        },
      },
      {
        type: 3,
        voice_item: { media: { encrypt_query_param: "p-voice" } },
      },
      {
        type: 5,
        video_item: {
          file_size: 456,
          media: { encrypt_query_param: "p-video", aes_key: "key-video" },
        },
      },
      { type: 7, link_item: { url: "https://example.com" } },
    ]),
  );

  assert.equal(attachments.length, 4);
  assert.deepEqual(
    attachments.map((item) => item.kind),
    ["file", "image", "voice", "video"],
  );
  assert.equal(attachments[0].name, "报表.xlsx");
  assert.equal(attachments[0].size, 123);
  assert.equal(attachments[0].media?.encrypt_query_param, "p-file");
  assert.equal(attachments[1].aeskey, "00112233445566778899aabbccddeeff");
  assert.equal(attachments[2].name.startsWith("voice-"), true);
  assert.equal(attachments[3].size, 456);
});

test("只有 media.full_url 的文件也能识别", () => {
  const attachments = extractAttachments(
    fakeMessage([
      {
        type: 4,
        file_item: {
          file_name: "云端.pdf",
          media: { full_url: "https://example.com/file", aes_key: "key" },
        },
      },
    ]),
  );

  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].fullUrl, "https://example.com/file");
  assert.equal(attachments[0].media?.full_url, "https://example.com/file");
});

test("引用消息里的附件会被提取，重复附件只算一次", () => {
  const fileItem = {
    type: 4,
    file_item: {
      file_name: "引用.docx",
      media: { encrypt_query_param: "p-ref", aes_key: "key-ref" },
    },
  };
  const attachments = extractAttachments(
    fakeMessage([
      { type: 1, text_item: { text: "看这个" }, ref_msg: { message_item: fileItem } },
      fileItem,
    ]),
  );

  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].name, "引用.docx");
});

test("文件名清洗：路径穿越、非法字符和保留名", () => {
  assert.equal(sanitizeFileName("..\\..\\etc\\passwd.txt", "fallback.bin"), "passwd.txt");
  assert.equal(sanitizeFileName("a<b>c:d?.pdf", "fallback.bin"), "a_b_c_d_.pdf");
  assert.equal(sanitizeFileName("CON.txt", "fallback.bin"), "_CON.txt");
  assert.equal(sanitizeFileName("  ...  ", "fallback.bin"), "fallback.bin");
  assert.equal(sanitizeFileName("a".repeat(200) + ".pdf", "fallback.bin").length, 100);
});

test("文件名清洗：默认拒绝可执行和脚本扩展名", () => {
  for (const name of ["virus.exe", "run.bat", "x.ps1", "code.js"]) {
    assert.throws(() => sanitizeFileName(name, "fallback.bin", true), MediaError);
  }
  assert.equal(sanitizeFileName("报告.pdf", "fallback.bin", true), "报告.pdf");
});

test("AES-128-ECB 加解密可往返，密文长度按 PKCS#7 补齐", () => {
  const key = crypto.randomBytes(16);
  for (const size of [0, 1, 15, 16, 17, 1000]) {
    const plain = crypto.randomBytes(size);
    const cipher = encryptAesEcb(plain, key);
    assert.equal(cipher.length, aesEcbPaddedSize(size));
    assert.equal(cipher.length % 16, 0);
    assert.deepEqual(decryptAesEcb(cipher, key), plain);
  }
  assert.equal(aesEcbPaddedSize(0), 16);
  assert.equal(aesEcbPaddedSize(15), 16);
  assert.equal(aesEcbPaddedSize(16), 32);
});

test("密钥兼容十六进制、base64(十六进制字符串)、base64(原始字节)", () => {
  const raw = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const hex = raw.toString("hex");
  const fromHex = parseAesKey(hex);
  const fromBase64Hex = parseAesKey(Buffer.from(hex, "utf-8").toString("base64"));
  const fromBase64Raw = parseAesKey(raw.toString("base64"));

  assert.deepEqual(fromHex, raw);
  assert.deepEqual(fromBase64Hex, raw);
  assert.deepEqual(fromBase64Raw, raw);
  assert.throws(() => parseAesKey(""), MediaError);
  assert.throws(() => parseAesKey("not-a-key"), MediaError);
});

test("构造发送用的 media_item：文件、图片、视频字段正确", () => {
  const upload: UploadResult = {
    encryptQueryParam: "param-1",
    aesKeyB64: Buffer.from("00112233445566778899aabbccddeeff", "utf-8").toString("base64"),
    ciphertextSize: 32,
    rawSize: 17,
    rawMd5: "0123456789abcdef0123456789abcdef",
    uploadParam: "param-1",
    xEncryptedParam: "x-param-1",
  };
  const baseFile: OutboxFile = {
    path: path.join(TEST_ROOT, "x.txt"),
    name: "说明.txt",
    size: 17,
    mediaType: 3,
  };

  const fileItem = buildMediaItem(upload, baseFile) as unknown as Record<string, any>;
  assert.equal(fileItem.type, 4);
  assert.equal(fileItem.file_item.file_name, "说明.txt");
  assert.equal(fileItem.file_item.len, "17");
  assert.equal(fileItem.file_item.file_size, 17);
  assert.equal(fileItem.file_item.md5, upload.rawMd5);
  assert.equal(fileItem.file_item.media.encrypt_query_param, "param-1");
  assert.equal(fileItem.file_item.media.aes_key, upload.aesKeyB64);
  assert.equal(fileItem.file_item.media.encrypt_type, 1);

  const imageItem = buildMediaItem(upload, { ...baseFile, mediaType: 1 }) as unknown as Record<string, any>;
  assert.equal(imageItem.type, 2);
  assert.equal(imageItem.image_item.mid_size, 32);

  const videoItem = buildMediaItem(upload, { ...baseFile, mediaType: 2 }) as unknown as Record<string, any>;
  assert.equal(videoItem.type, 5);
  assert.equal(videoItem.video_item.video_size, 32);
  assert.equal(videoItem.video_item.video_md5, upload.rawMd5);
});

test("outbox 收集：递归、排序、跳过隐藏/临时/空文件", () => {
  const turnDir = tempDir("outbox");
  fs.writeFileSync(path.join(turnDir, "b.PNG"), "x");
  fs.writeFileSync(path.join(turnDir, "a.pdf"), "pdf");
  fs.writeFileSync(path.join(turnDir, ".hidden"), "x");
  fs.writeFileSync(path.join(turnDir, "skip.tmp"), "x");
  fs.writeFileSync(path.join(turnDir, "empty.txt"), "");
  fs.mkdirSync(path.join(turnDir, "sub"));
  fs.writeFileSync(path.join(turnDir, "sub", "c.mp4"), "video");

  const files = listOutboxFiles(turnDir);

  assert.deepEqual(
    files.map((file) => file.name),
    ["a.pdf", "b.PNG", "c.mp4"],
  );
  assert.equal(files.find((file) => file.name === "a.pdf")?.mediaType, 3);
  assert.equal(files.find((file) => file.name === "b.PNG")?.mediaType, 1);
  assert.equal(files.find((file) => file.name === "c.mp4")?.mediaType, 2);
});

test("outbox 根目录兜底：只收本轮开始后新写的文件", () => {
  const turnDir = tempDir("turn");
  const rootDir = tempDir("root");
  const oldFile = path.join(rootDir, "old.txt");
  const newFile = path.join(rootDir, "new.pdf");
  fs.writeFileSync(oldFile, "old");
  fs.writeFileSync(newFile, "new");

  const since = Date.now();
  const oldTime = new Date(since - 60_000);
  fs.utimesSync(oldFile, oldTime, oldTime);

  const files = listOutboxFiles(turnDir, { since, rootDir });

  assert.equal(files.length, 1);
  assert.equal(files[0].name, "new.pdf");
});

test("附件提示词说明路径、大小和只读要求", () => {
  const downloaded: DownloadedAttachment[] = [
    {
      kind: "file",
      name: "报表.xlsx",
      localPath: "/tmp/demo/x.xlsx",
      claudePath: "/tmp/demo/x.xlsx",
      size: 2048,
      sidecarPath: "/tmp/demo/x.xlsx.extracted.txt",
      sidecarClaudePath: "/tmp/demo/x.xlsx.extracted.txt",
    },
  ];

  const prompt = buildAttachmentPrompt(downloaded, false);

  assert.match(prompt, /报表\.xlsx/);
  assert.match(prompt, /2\.0KB/);
  assert.match(prompt, /\/tmp\/demo\/x\.xlsx\.extracted\.txt/);
  assert.match(prompt, /不要执行/);
  assert.match(prompt, /没有文字说明/);
  assert.match(prompt, /不要读取或分析文件内容/);

  const withRequirement = buildAttachmentPrompt(downloaded, true);
  assert.doesNotMatch(withRequirement, /没有文字说明/);
  assert.match(withRequirement, /只按用户这次的要求处理/);

  const videoPrompt = buildAttachmentPrompt(
    [
      {
        kind: "video",
        name: "口播.mp4",
        localPath: "/tmp/demo/口播.mp4",
        claudePath: "/tmp/demo/口播.mp4",
        size: 1024,
        sidecarPath: "/tmp/demo/口播.mp4.transcript.txt",
        sidecarClaudePath: "/tmp/demo/口播.mp4.transcript.txt",
      },
    ],
    true,
  );
  assert.match(videoPrompt, /已经由系统离线转写成文字/);
  assert.match(videoPrompt, /只输出整理后的成稿/);
  assert.match(videoPrompt, /不要附时间戳/);
  assert.equal(buildAttachmentPrompt([], false), "");
});

test("本机直连用户按 KNOWLEDGE_BASE_DIR 获得知识库路径，沙箱用户不获得", () => {
  const prevKb = process.env.KNOWLEDGE_BASE_DIR;
  const prevInbox = process.env.KNOWLEDGE_BASE_INBOX_DIR;
  try {
    delete process.env.KNOWLEDGE_BASE_DIR;
    delete process.env.KNOWLEDGE_BASE_INBOX_DIR;
    const withoutKb = buildLocalKnowledgePrompt(false);
    assert.ok(!withoutKb.includes("[本机知识库]"));
    assert.match(withoutKb, /只返回文本消息/);
    assert.match(withoutKb, /不要自己运行 src\/add-account\.ts/);
    assert.match(withoutKb, /不要等待扫码进程/);

    process.env.KNOWLEDGE_BASE_DIR = "/data/my-kb";
    const withKb = buildLocalKnowledgePrompt(false);
    assert.ok(withKb.includes("[本机知识库]"));
    assert.ok(withKb.includes("/data/my-kb"));
    assert.ok(withKb.includes("Raw sources"));
    assert.match(withKb, /不要花时间搜索/);

    assert.equal(buildLocalKnowledgePrompt(true), "");
  } finally {
    if (prevKb === undefined) delete process.env.KNOWLEDGE_BASE_DIR;
    else process.env.KNOWLEDGE_BASE_DIR = prevKb;
    if (prevInbox === undefined) delete process.env.KNOWLEDGE_BASE_INBOX_DIR;
    else process.env.KNOWLEDGE_BASE_INBOX_DIR = prevInbox;
  }
});

test("语音转写最终输出只保留 [[FINAL]] 后的文案", () => {
  const raw = [
    "原始转写（带时间戳）",
    "[0.0-4.9] 家人们一节课不到10块钱",
    "[[FINAL]]",
    "家人们，一节课不到 10 块钱。",
  ].join("\n");
  assert.equal(extractFinalTranscriptReply(raw), "家人们，一节课不到 10 块钱。");
});

test("语音转写没有 [[FINAL]] 时去掉时间戳、标题和存疑段落", () => {
  const raw = [
    "原始转写（带时间戳）",
    "[0.0-4.9] 家人们一节课不到10块钱",
    "整理后的文案",
    "家人们，一节课不到 10 块钱。",
    "识别存疑处",
    "work body -> WorkBuddy",
  ].join("\n");
  assert.equal(extractFinalTranscriptReply(raw), "家人们，一节课不到 10 块钱。");
  assert.equal(extractFinalTranscriptReply("家人们，一节课不到 10 块钱。"), "家人们，一节课不到 10 块钱。");
});

test("文件扩展名映射和大小格式化", () => {
  assert.equal(mediaTypeForName("a.jpg"), 1);
  assert.equal(mediaTypeForName("a.mp4"), 2);
  assert.equal(mediaTypeForName("a.pdf"), 3);
  assert.equal(formatSize(0), "0B");
  assert.equal(formatSize(1023), "1023B");
  assert.equal(formatSize(1024), "1.0KB");
  assert.equal(formatSize(1024 * 1024), "1.0MB");
  assert.equal(formatSize(-1), "未知大小");
});

test("空 outbox 目录会被删除，有文件的目录保留", () => {
  const root = tempDir("workspace");
  const outboxHost = path.join(root, "outbox");
  fs.mkdirSync(outboxHost, { recursive: true });
  const workspace: UserWorkspace = {
    hostRoot: root,
    claudeRoot: root,
    inboxHost: path.join(root, "inbox"),
    inboxClaude: path.join(root, "inbox"),
    outboxHost,
    outboxClaude: outboxHost,
  };

  const emptyTurn = createOutboxTurn(workspace);
  assert.equal(removeOutboxTurnIfEmpty(emptyTurn), true);
  assert.equal(fs.existsSync(emptyTurn.hostDir), false);

  const fullTurn = createOutboxTurn(workspace);
  fs.writeFileSync(path.join(fullTurn.hostDir, "result.txt"), "data");
  assert.equal(removeOutboxTurnIfEmpty(fullTurn), false);
  assert.equal(fs.existsSync(fullTurn.hostDir), true);

  const oldEmpty = path.join(outboxHost, "old-empty");
  fs.mkdirSync(oldEmpty);
  const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
  fs.utimesSync(oldEmpty, oldTime, oldTime);
  assert.equal(cleanupEmptyOutboxTurns(workspace), 1);
  assert.equal(fs.existsSync(oldEmpty), false);
  assert.equal(fs.existsSync(fullTurn.hostDir), true);
});


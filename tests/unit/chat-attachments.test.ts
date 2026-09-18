// Requirements: PR-005, PR-008, SR-003, AC-007（E-168：对话内附件的解析与注入）
import { describe, expect, it } from "vitest";
import {
  MAX_ATTACHMENT_CHARS, MAX_CHAT_ATTACHMENTS, MAX_TEXT_FILE_BYTES, createChatAttachmentResolver, renderChatAttachments,
} from "@/src/modules/knowledge/application/chat-attachments";
import { createAgentRunSchema } from "@/src/modules/agent/application/schemas";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { InMemoryKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import { createDevelopmentRequestContext, DEMO_TENANT_ID } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const OTHER_ID = "10000000-0000-4000-8000-000000000002";
const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");
const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x61, 0x74, 0x74]);

function fixture() {
  const repository = new InMemoryKnowledgeRepository(false);
  const files = new InMemoryFileStore();
  const log = new InMemoryFileAccessLogRepository();
  const knowledge = new KnowledgeService(repository, () => FIXED_NOW, files, undefined, log);
  const drafts = new KnowledgeDraftService(new InMemoryKnowledgeDraftRepository(), knowledge, () => FIXED_NOW, files, undefined, log);
  return { knowledge, drafts, log, resolve: createChatAttachmentResolver(drafts) };
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return { ...createDevelopmentRequestContext("chat-attachments"), ...overrides };
}

const ref = (draft: { id: string; fileName?: string; mediaType?: string; sizeBytes?: number; contentDigest: string }) => ({
  domain: "draft" as const, id: draft.id, name: draft.fileName, mediaType: draft.mediaType,
  sizeBytes: draft.sizeBytes, digest: draft.contentDigest,
});

describe("E-168 附件解析：读得到什么", () => {
  it("文本附件内联正文并带截断告知；不截断时明说读到了全文", async () => {
    const { drafts, resolve } = fixture();
    const short = await drafts.createTextDraft(context(), { title: "会议纪要", content: "本周例会：上线时间不变。" });
    const long = await drafts.createTextDraft(context(), { title: "长通知", content: "第二条 适用范围。".repeat(2_000) });

    const [shortResolved] = await resolve(context(), [ref(short)]);
    expect(shortResolved).toMatchObject({ contentIncluded: true, truncated: false, classification: "internal" });
    expect(shortResolved.content).toContain("上线时间不变");
    expect(shortResolved.note).toContain("已读到全文");

    const [longResolved] = await resolve(context(), [ref(long)]);
    expect(longResolved).toMatchObject({ contentIncluded: true, truncated: true, contentChars: MAX_ATTACHMENT_CHARS });
    expect(longResolved.content).toHaveLength(MAX_ATTACHMENT_CHARS);
    expect(longResolved.note).toContain("已截断");
    expect(longResolved.note).toContain(String(long.content!.length));
  });

  it("文件附件（PDF）显式降级：说清“读不到内容、不要按文件名猜”，而不是给空字符串", async () => {
    const { drafts, resolve } = fixture();
    const file = await drafts.createFileDraft(context(), {
      title: "扫描件", fileName: "scan.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    const [resolved] = await resolve(context(), [ref(file)]);
    expect(resolved).toMatchObject({ contentIncluded: false, contentChars: 0, name: "scan.pdf", mediaType: "application/pdf" });
    expect(resolved.content).toBeUndefined();
    expect(resolved.note).toContain("没有文本抽取能力");
    expect(resolved.note).toContain("不要根据文件名猜测内容");
  });

  it("别人的草稿当作不存在：不内联内容、不抛错、并明确让模型忽略它", async () => {
    const { drafts, resolve } = fixture();
    const draft = await drafts.createTextDraft(context(), { title: "他人的草稿", content: "不该被看到的内容。" });

    const [resolved] = await resolve(context({ actorId: OTHER_ID, permissions: ["document:read", "document:create"] }), [ref(draft)]);
    expect(resolved.contentIncluded).toBe(false);
    expect(resolved.content).toBeUndefined();
    expect(resolved.note).toContain("不存在或不属于当前用户");
    expect(resolved.note).toContain("不要假设它包含什么");
  });

  it("被丢弃或已过期的附件照实说明原因，不假装读到了", async () => {
    const { drafts, resolve } = fixture();
    const discarded = await drafts.createTextDraft(context(), { title: "会被丢弃的草稿", content: "正文。" });
    await drafts.discardDraft(context(), discarded.id);

    const [resolved] = await resolve(context(), [ref(discarded)]);
    expect(resolved.contentIncluded).toBe(false);
    expect(resolved.note).toContain("当前读不到");
  });

  it("机密附件由人在草稿区创建时仍按门禁判定：Agent 读取受限级一律拒绝", async () => {
    const { drafts, resolve } = fixture();
    const restricted = await drafts.createTextDraft(context(), { title: "受限附件", content: "受控内容。", classification: "restricted" });

    const [resolved] = await resolve(context(), [ref(restricted)]);
    // 受限级不进模型（内核第 4 条）：解析结果必须是"读不到"，而不是把受控内容内联进上下文。
    expect(resolved.contentIncluded).toBe(false);
    expect(resolved.content).toBeUndefined();
    expect(resolved.note).toContain("当前读不到");
  });

  it("一次最多解析 5 份附件，且每份都独立判定", async () => {
    const { drafts, resolve } = fixture();
    const text = await drafts.createTextDraft(context(), { title: "文本附件", content: "正文。" });
    const file = await drafts.createFileDraft(context(), { title: "文件附件", fileName: "a.pdf", mediaType: "application/pdf", bytes: pdf() });
    const refs = Array.from({ length: 7 }, (_, index) => ref(index % 2 === 0 ? text : file));

    const resolved = await resolve(context(), refs);
    expect(resolved).toHaveLength(MAX_CHAT_ATTACHMENTS);
    expect(resolved.some((item) => item.contentIncluded)).toBe(true);
    expect(resolved.some((item) => !item.contentIncluded)).toBe(true);
  });

  it("解析附件会写访问账本（内容读取必须留痕）", async () => {
    const { drafts, log, resolve } = fixture();
    const draft = await drafts.createTextDraft(context(), { title: "留痕用草稿", content: "正文。" });
    await resolve(context(), [ref(draft)]);

    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    expect(entries.some((entry) => entry.action === "read_content" && entry.actorType === "agent" && entry.outcome === "succeeded")).toBe(true);
  });
});

describe("E-168 附件注入：模型到底看到什么", () => {
  it("渲染结果只对读到的附件内联内容，并把它包成不可信资料", async () => {
    const { drafts, resolve } = fixture();
    const text = await drafts.createTextDraft(context(), { title: "制度草稿", content: "第一条 目的。" });
    const file = await drafts.createFileDraft(context(), { title: "附件", fileName: "b.pdf", mediaType: "application/pdf", bytes: pdf() });

    const resolved = await resolve(context(), [ref(text), ref(file)]);
    const rendered = renderChatAttachments(resolved);
    expect(rendered).toContain("<attachments>");
    expect(rendered).toContain("第一条 目的。");
    expect(rendered).toContain(`<attachment_content id="${text.id}">`);
    // 读不到的那份：只有说明，没有内容块。
    expect(rendered).not.toContain(`<attachment_content id="${file.id}">`);
    expect(rendered).toContain("b.pdf");
    expect(renderChatAttachments([])).toBe("");
  });

  it("文本型**文件**附件（.txt）也读得到；超大文本附件显式说明超过了上限", async () => {
    const { drafts, resolve } = fixture();
    const textFile = await drafts.createFileDraft(context(), {
      title: "培训通知", fileName: "notice.txt", mediaType: "text/plain",
      bytes: new TextEncoder().encode("下周三上午十点培训，请提前十分钟到场。"),
    });
    const huge = await drafts.createFileDraft(context(), {
      title: "超大文本", fileName: "huge.txt", mediaType: "text/plain",
      bytes: new TextEncoder().encode("x".repeat(MAX_TEXT_FILE_BYTES + 10)),
    });

    const [small] = await resolve(context(), [ref(textFile)]);
    expect(small).toMatchObject({ contentIncluded: true, name: "notice.txt" });
    expect(small.content).toContain("下周三上午十点培训");

    const [tooBig] = await resolve(context(), [ref(huge)]);
    expect(tooBig.contentIncluded).toBe(false);
    expect(tooBig.note).toContain("超过解码上限");
  });
});

describe("E-168 附件输入契约", () => {
  it("只接受草稿域引用；超过 5 份、摘要格式不对、多余字段都被拒绝", () => {
    const base = { message: "看看附件" };
    expect(createAgentRunSchema.safeParse({ ...base, attachments: [{ domain: "draft", id: "11111111-1111-4111-8111-111111111111" }] }).success).toBe(true);
    // 企业库条目不能当附件传进来（要走工具，不走这条路）。
    expect(createAgentRunSchema.safeParse({ ...base, attachments: [{ domain: "library", id: "11111111-1111-4111-8111-111111111111" }] }).success).toBe(false);
    expect(createAgentRunSchema.safeParse({ ...base, attachments: [{ domain: "draft", id: "11111111-1111-4111-8111-111111111111", digest: "not-a-digest" }] }).success).toBe(false);
    expect(createAgentRunSchema.safeParse({ ...base, attachments: [{ domain: "draft", id: "11111111-1111-4111-8111-111111111111", storageRef: "local://x" }] }).success).toBe(false);
    const six = Array.from({ length: 6 }, () => ({ domain: "draft" as const, id: "11111111-1111-4111-8111-111111111111" }));
    expect(createAgentRunSchema.safeParse({ ...base, attachments: six }).success).toBe(false);
  });
});

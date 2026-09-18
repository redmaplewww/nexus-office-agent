import { z } from "zod";

/**
 * 对话内附件（E-168）：消息里带的是**引用**，不是字节。
 *
 * 为什么只允许 `domain: "draft"`：人在对话里附一份文件，它先落进草稿区（只有自己可见、7 天清理、
 * 不进检索），运行时再由门禁决定"这次能不能把正文给模型"。收窄域既让契约清楚，
 * 也避免有人拿这条路去引用企业库里的任意条目。
 */
export const chatAttachmentSchema = z.object({
  domain: z.literal("draft"),
  id: z.uuid(),
  name: z.string().trim().min(1).max(255).optional(),
  mediaType: z.string().trim().min(3).max(160).optional(),
  sizeBytes: z.number().int().min(0).max(25 * 1024 * 1024).optional(),
  digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
}).strict();

export const createAgentRunSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  contextRefs: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  clientRequestId: z.string().trim().min(8).max(160).optional(),
  conversationId: z.uuid().optional(),
  // 单条消息最多 5 个附件（消息表另有 ≤10 的硬约束兜底）。
  attachments: z.array(chatAttachmentSchema).max(5).optional(),
});

export const confirmProposalSchema = z.object({
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
});

export const amendProposalSchema = z.object({
  proposalHash: z.string().regex(/^[a-f0-9]{64}$/),
  input: z.unknown(),
});

export const controlAgentJobSchema = z.object({
  requestId: z.uuid(),
  action: z.enum(["cancel", "retry", "mark_succeeded", "mark_failed", "record_compensated"]),
  reason: z.string().trim().min(8).max(500),
  evidenceDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  evidenceSummary: z.string().trim().min(4).max(500).optional(),
}).strict().superRefine((value, context) => {
  if (value.action !== "cancel" && !value.evidenceDigest) {
    context.addIssue({ code: "custom", path: ["evidenceDigest"], message: "人工核对操作必须附带证据摘要。" });
  }
});

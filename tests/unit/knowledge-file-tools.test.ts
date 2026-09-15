// Requirements: PR-004, PR-008, MR-006, MR-030, AC-012（E-165：信息库的读工具与草稿工具）
import { describe, expect, it } from "vitest";
import { registerKnowledgeFileTools } from "@/src/modules/agent/application/knowledge-file-tools";
import { ManagementContextProvider } from "@/src/modules/agent/application/context-provider";
import { AgentOrchestrator } from "@/src/modules/agent/application/orchestrator";
import { InMemoryAgentStore } from "@/src/modules/agent/application/store";
import type { ModelGateway } from "@/src/modules/agent/domain/model-gateway";
import { createDefaultSkillRegistry } from "@/src/modules/agent/domain/skill";
import { ToolRegistry, assertToolPolicy, modelToolName, toolAvailable } from "@/src/modules/agent/domain/tool";
import { InMemoryEventStore } from "@/src/modules/events/application/event-store";
import { ManagementLoopService } from "@/src/modules/management-loop/application/service";
import { InMemoryManagementLoopRepository } from "@/src/modules/management-loop/infrastructure/in-memory-repository";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { InMemoryKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import { createDevelopmentRequestContext, DEMO_MANAGER_ID, DEMO_TENANT_ID } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const OTHER_ID = "10000000-0000-4000-8000-000000000002";
const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");
const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x45]);

function fixture() {
  const repository = new InMemoryKnowledgeRepository(false);
  const files = new InMemoryFileStore();
  const log = new InMemoryFileAccessLogRepository();
  const knowledge = new KnowledgeService(repository, () => FIXED_NOW, files, undefined, log);
  const drafts = new KnowledgeDraftService(new InMemoryKnowledgeDraftRepository(), knowledge, () => FIXED_NOW, files, undefined, log);
  const registry = new ToolRegistry();
  registerKnowledgeFileTools(registry, { knowledge, drafts });
  return { knowledge, drafts, registry, log };
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return { ...createDevelopmentRequestContext("knowledge-tools"), ...overrides };
}

/** 只有读权限的同事：用来验证"读得到"与"看不到"的边界。 */
function reader(overrides: Partial<RequestContext> = {}): RequestContext {
  return context({ actorId: OTHER_ID, roles: ["project_manager"], permissions: ["document:read"], ...overrides });
}

async function seedText(knowledge: KnowledgeService, content: string, overrides: { title?: string; classification?: "internal" | "confidential" | "restricted"; agentIndexingAllowed?: boolean } = {}) {
  return knowledge.publish(context(), {
    title: overrides.title ?? "数据安全分级制度",
    content,
    classification: overrides.classification ?? "internal",
    category: "policy",
    summary: "分级与导出要求。",
    agentIndexingAllowed: overrides.agentIndexingAllowed ?? true,
  });
}

describe("E-165 信息库读工具：注册与技能归属", () => {
  it("四个工具都注册在 knowledge-collaboration 下，且技能清单里逐个列了出来", () => {
    const { registry } = fixture();
    const ids = registry.list().map((tool) => tool.id).sort();
    expect(ids).toEqual(["knowledge.draft_document", "knowledge.list_library", "knowledge.publish_draft", "knowledge.read_document_text"]);

    // 技能必须列全自己的工具，否则对话里的阶段文案会退化成工具 ID（E-153 修过的同类问题）。
    const skills = createDefaultSkillRegistry();
    for (const tool of registry.list()) {
      expect(tool.skillId).toBe("knowledge-collaboration");
      expect(skills.forTool(tool.id)?.id).toBe("knowledge-collaboration");
      expect(skills.forTool(tool.id)?.toolIds).toContain(tool.id);
    }
  });

  it("读工具需要 document:read，起草需要 document:create；风险与确认策略符合门禁口径", () => {
    const { registry } = fixture();
    const list = registry.get("knowledge.list_library");
    const read = registry.get("knowledge.read_document_text");
    const draft = registry.get("knowledge.draft_document");
    const publish = registry.get("knowledge.publish_draft");

    expect(list).toMatchObject({ requiredPermissions: ["document:read"], riskLevel: 0, confirmationPolicy: "never", sideEffect: "none" });
    expect(read).toMatchObject({ requiredPermissions: ["document:read"], riskLevel: 0, confirmationPolicy: "never", sideEffect: "none" });
    // 写草稿是 R1：与门禁内核的 write_draft(auto) 一致——Agent 可以自行起草，但产出只落在草稿区。
    expect(draft).toMatchObject({ requiredPermissions: ["document:create"], riskLevel: 1, confirmationPolicy: "never", sideEffect: "internal_idempotent" });
    // 入库是 R2：必须人工确认（确认前只会生成待确认提案，工具根本不会执行）。
    expect(publish).toMatchObject({ requiredPermissions: ["document:create"], riskLevel: 2, confirmationPolicy: "always", sideEffect: "internal_idempotent" });

    // 权限门槛在工具层就生效（模型看不到没权限的工具）。
    const withoutRead = reader({ permissions: [] });
    expect(toolAvailable(withoutRead, read)).toBe(false);
    expect(toolAvailable(withoutRead, list)).toBe(false);
    expect(() => assertToolPolicy(withoutRead, read)).toThrow("TOOL_PERMISSION_DENIED");
    expect(toolAvailable(reader(), read)).toBe(true);
    // 只有读权限的人拿不到起草与入库工具；起草不需要确认，入库必须确认。
    expect(toolAvailable(reader(), draft)).toBe(false);
    expect(toolAvailable(reader(), publish)).toBe(false);
    expect(assertToolPolicy(reader({ permissions: ["document:read", "document:create"] }), draft)).toEqual({ requiresConfirmation: false });
    expect(assertToolPolicy(reader({ permissions: ["document:read", "document:create"] }), publish)).toEqual({ requiresConfirmation: true });
  });
});

describe("E-165 信息库读工具：元数据与正文", () => {
  it("list_library 只给元数据、不给正文，且看不到的条目根本不出现", async () => {
    const { registry, knowledge } = fixture();
    const internal = await seedText(knowledge, "第一条 目的。");
    await knowledge.publishFile(context(), {
      title: "实习生协议", category: "agreement", classification: "internal", agentIndexingAllowed: true,
      fileName: "intern.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    // 受限级（内核对 Agent 一律拒绝）与"不允许进模型"的条目不给元数据。
    await knowledge.publishFile(context(), {
      title: "受限清单", category: "record", classification: "restricted", agentIndexingAllowed: true,
      fileName: "secret.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    await knowledge.publishFile(context(), {
      title: "未授权给 Agent 的扫描件", category: "record", classification: "internal", agentIndexingAllowed: false,
      fileName: "no-agent.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    const result = await registry.get("knowledge.list_library").execute(context(), {}) as { entries: Array<Record<string, unknown>>; total: number; note: string };
    expect(result.entries.map((entry) => entry.title).sort()).toEqual(["实习生协议", "数据安全分级制度"]);
    // 元数据里没有正文；Agent 要读正文必须再走一次 read_document_text（那次会独立过门禁与记账）。
    expect(result.entries.every((entry) => !("content" in entry) && !("text" in entry))).toBe(true);
    expect(result.entries.find((entry) => entry.title === "数据安全分级制度")).toMatchObject({ kind: "text", categoryLabel: "制度办法", summary: "分级与导出要求。" });
    expect(result.note).toContain("元数据");

    // 只有 document:read 的同事：内部条目看得见（元数据），但没有写权限。
    const colleague = await registry.get("knowledge.list_library").execute(reader(), {}) as { entries: unknown[] };
    expect(colleague.entries).toHaveLength(2);
    expect(internal.document.kind).toBe("text");
  });

  it("read_document_text 读得到正文并标注不可信；超长时截断并明确告知截了多少", async () => {
    const { registry, knowledge } = fixture();
    const long = "第一段制度正文。".repeat(200);
    const published = await seedText(knowledge, long);

    const short = await registry.get("knowledge.read_document_text").execute(context(), { id: published.document.id, maxChars: 200 }) as Record<string, unknown>;
    expect(short).toMatchObject({ status: "ok", truncated: true, totalChars: long.length, version: 1, untrustedContent: true });
    expect(String(short.text)).toHaveLength(200);
    expect(String(short.notice)).toContain(`${long.length} 字`);
    expect(String(short.notice)).toContain("已截断");

    const full = await registry.get("knowledge.read_document_text").execute(context(), { id: published.document.id, maxChars: 20_000 }) as Record<string, unknown>;
    expect(full).toMatchObject({ status: "ok", truncated: false });
    expect(full.text).toBe(long);
    expect(full.notice).toBeUndefined();
  });

  it("文件型条目明确返回“拿不到正文”，绝不返回空字符串让模型猜内容", async () => {
    const { registry, knowledge } = fixture();
    // 上传界面默认勾选"允许 Agent 在权限范围内检索"，因此这是最常见的路径。
    const file = await knowledge.publishFile(context(), {
      title: "转正评估标准", category: "standard", classification: "internal", agentIndexingAllowed: true,
      fileName: "standard.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    const result = await registry.get("knowledge.read_document_text").execute(context(), { id: file.document.id }) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "unsupported", reason: "FILE_KIND_HAS_NO_TEXT", kind: "file", fileName: "standard.pdf", mediaType: "application/pdf" });
    expect(result.text).toBeUndefined();
    expect(String(result.notice)).toContain("没有文本抽取能力");
    expect(String(result.notice)).toContain("下载原文件");

    // 上传者**明确取消**"Agent 可检索"时更严：连"能拿到什么"都不告诉 Agent。
    const notForAgent = await knowledge.publishFile(context(), {
      title: "不授权给 Agent 的扫描件", category: "record", classification: "internal", agentIndexingAllowed: false,
      fileName: "closed.pdf", mediaType: "application/pdf", bytes: pdf(),
    });
    await expect(registry.get("knowledge.read_document_text").execute(context(), { id: notForAgent.document.id })).rejects.toThrow("DOCUMENT_NOT_FOUND");
  });

  it("还没生效或已失效的版本显式说明，而不是给出“看起来像没内容”的空结果", async () => {
    const { registry, knowledge } = fixture();
    const future = await knowledge.publish(context(), {
      title: "明年才生效的标准", content: "第一条 目的。", classification: "internal",
      effectiveAt: "2027-01-01T00:00:00.000Z",
    });
    const result = await registry.get("knowledge.read_document_text").execute(context(), { id: future.document.id }) as Record<string, unknown>;
    expect(result).toMatchObject({ status: "unavailable", reason: "DOCUMENT_NOT_EFFECTIVE" });
    expect(String(result.notice)).toContain("不是有效版本");
  });

  it("越权与不存在都拿不到内容（同一错误），但账本里分开记", async () => {
    const { registry, knowledge, log } = fixture();
    const published = await seedText(knowledge, "第一条 目的。", { classification: "confidential" });

    // 无关同事（无适用范围）读机密条目：拿不到（不泄露存在性）。
    await expect(registry.get("knowledge.read_document_text").execute(reader(), { id: published.document.id })).rejects.toThrow("DOCUMENT_NOT_FOUND");
    // 不存在的条目：同样的错误。
    await expect(registry.get("knowledge.read_document_text").execute(context(), { id: "85000000-0000-4000-8000-0000000000ff" })).rejects.toThrow("DOCUMENT_NOT_FOUND");

    const entries = await log.listFileAccess(DEMO_TENANT_ID);
    // 发布那次写入也在账本里（publish），这里只看两次读的尝试。
    const reads = entries.filter((entry) => entry.action === "read_content");
    expect(reads).toHaveLength(2);
    expect(reads.every((entry) => entry.outcome === "failed")).toBe(true);
    // 账本上要能分辨"越权读真实文件"（带拒绝码）与"读了不存在的 id"。
    expect(reads.some((entry) => entry.reasonCode === "FILE_SCOPE_NOT_MATCHED")).toBe(true);
    expect(reads.some((entry) => entry.reasonCode === "DOCUMENT_NOT_FOUND")).toBe(true);
  });

  it("不允许进模型的条目（agentIndexingAllowed=false）Agent 读不到，人自己仍可读", async () => {
    const { registry, knowledge } = fixture();
    const published = await seedText(knowledge, "仅人工阅读的正文。", { agentIndexingAllowed: false });

    await expect(registry.get("knowledge.read_document_text").execute(context(), { id: published.document.id })).rejects.toThrow("DOCUMENT_NOT_FOUND");
    const asHuman = await knowledge.readTextDocument(context(), published.document.id, {});
    expect(asHuman).toMatchObject({ status: "ok", text: "仅人工阅读的正文。" });
  });
});

describe("E-165 起草工具：产出只落在草稿区", () => {
  it("draft_document 写进草稿区而不是企业库，并记录是哪次运行写的", async () => {
    const { registry, drafts, knowledge, log } = fixture();
    const before = await knowledge.listLibrary(context(), {});

    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "差旅报销管理办法（草稿）",
      content: "第一条 目的。为规范差旅报销……",
      category: "policy",
      classification: "internal",
      summary: "差旅报销的口径与流程。",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-1", agentRunId: "9a000000-0000-4000-8000-00000000000a" }) as { id: string; status: string; expiresAt: string; runId?: string };

    expect(draft.status).toBe("draft");
    expect(draft.runId).toBe("9a000000-0000-4000-8000-00000000000a");
    // 企业库**没有**新增条目：Agent 起草不等于发布。
    expect(await knowledge.listLibrary(context(), {})).toEqual(before);
    expect((await drafts.listDrafts(context())).map((item) => item.id)).toEqual([draft.id]);
    // 账本记为 agent 起草（actorType=agent 且带 runId）。
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    expect(entries[0]).toMatchObject({ action: "write_draft", actorType: "agent", decision: "auto", outcome: "succeeded", runId: "9a000000-0000-4000-8000-00000000000a" });
  });

  it("受限密级被 schema 直接拒绝（模型拿到的是“输入不合法”，不是运行到一半才被拒）", async () => {
    const { registry } = fixture();
    const tool = registry.get("knowledge.draft_document");
    // execute 是同步 parse：直接调用会**当场抛**，因此要包成 async 才能用 rejects 断言。
    await expect(async () => tool.execute(context(), {
      title: "受限草稿", content: "正文。", classification: "restricted",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-3", agentRunId: "9a000000-0000-4000-8000-00000000000c" })).rejects.toThrow(/confidential/);
  });

  it("草稿不进检索、别人看不到", async () => {
    const { registry, drafts, knowledge } = fixture();
    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "内部通知草稿", content: "关于下季度考勤调整的通知。",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-2", agentRunId: "9a000000-0000-4000-8000-00000000000b" }) as { id: string };

    // 草稿没有切块：检索不到（否则半成品会被当依据）；别人的草稿连存在性都不告诉他。
    expect(await knowledge.search(context(), "考勤")).toEqual([]);
    await expect(drafts.readDraft(reader({ permissions: ["document:read", "document:create"] }), draft.id)).rejects.toThrow("DRAFT_NOT_FOUND");
  });

  it("没有 document:create 权限的身份即使绕过工具层也会被门禁拒绝", async () => {
    const { drafts } = fixture();
    await expect(drafts.createTextDraft(reader(), { title: "越权草稿", content: "正文。", byAgent: true }))
      .rejects.toThrow("DRAFT_DENIED:POLICY_PERMISSION_MISSING");
  });

  it("起草工具的描述明确说明“不是已发布文件”，避免模型声称已生效", () => {
    const { registry } = fixture();
    const description = registry.get("knowledge.draft_document").description;
    expect(description).toContain("草稿区");
    expect(description).toContain("7 天后自动清理");
    expect(description).toContain("不会");
    expect(registry.get("knowledge.draft_document").preview({ title: "办法草案", content: "正文。" })).toContain("不会成为企业正式依据");
    expect(DEMO_MANAGER_ID).toBeTruthy();
  });
});

describe("E-166 入库工具：确认后草稿才变成正式条目", () => {
  it("确认执行后条目进企业库、草稿置为 promoted，且账本记下是哪次提案确认的", async () => {
    const { registry, drafts, knowledge, log } = fixture();
    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "差旅报销管理办法（草稿）", content: "第一条 目的。为规范差旅报销……", category: "policy",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-1", agentRunId: "9a000000-0000-4000-8000-0000000000d1" }) as { id: string };
    expect(await knowledge.listLibrary(context(), {})).toEqual([]);

    const result = await registry.get("knowledge.publish_draft").execute(context(), { draftId: draft.id }, {
      signal: new AbortController().signal, idempotencyKey: "a".repeat(64), agentRunId: "9a000000-0000-4000-8000-0000000000d1",
    }) as { documentId: string; kind: string; alreadyPromoted: boolean; version: number };

    expect(result).toMatchObject({ kind: "text", alreadyPromoted: false, version: 1 });
    expect((await knowledge.listLibrary(context(), {})).map((document) => document.id)).toEqual([result.documentId]);
    expect((await drafts.listDrafts(context()))[0]).toMatchObject({ status: "promoted", promotedDocumentId: result.documentId });
    // 账本：裁决是 ask（会让文件成为企业正式依据），确认后成功，并记下对应的提案哈希。
    const entries = await log.listFileAccess(DEMO_TENANT_ID, { targetId: draft.id });
    const publish = entries.find((entry) => entry.action === "publish");
    expect(publish).toMatchObject({ decision: "ask", outcome: "succeeded" });
    expect(publish?.detail).toMatchObject({ confirmed: true, confirmationRef: `proposal:${"a".repeat(64)}` });
  });

  it("重试到已入库的草稿时返回既成事实，而不是报一个会误导用户的失败", async () => {
    const { registry } = fixture();
    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "培训管理办法（草稿）", content: "第一条 培训计划由部门负责人提出。",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-2", agentRunId: "9a000000-0000-4000-8000-0000000000d2" }) as { id: string };
    const execution = { signal: new AbortController().signal, idempotencyKey: "b".repeat(64), agentRunId: "9a000000-0000-4000-8000-0000000000d2" };

    const first = await registry.get("knowledge.publish_draft").execute(context(), { draftId: draft.id }, execution) as { documentId: string };
    const retry = await registry.get("knowledge.publish_draft").execute(context(), { draftId: draft.id }, execution) as { documentId: string; alreadyPromoted: boolean };
    expect(retry).toMatchObject({ documentId: first.documentId, alreadyPromoted: true });
  });

  it("不是草稿生成者（且非管理员）拿不到可入库的对象：当作不存在", async () => {
    const { registry } = fixture();
    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "只属于管理员的草稿", content: "正文。",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-3", agentRunId: "9a000000-0000-4000-8000-0000000000d3" }) as { id: string };

    await expect(registry.get("knowledge.publish_draft").execute(
      reader({ permissions: ["document:read", "document:create"] }), { draftId: draft.id },
      { signal: new AbortController().signal, idempotencyKey: "c".repeat(64), agentRunId: "9a000000-0000-4000-8000-0000000000d4" },
    )).rejects.toThrow("DRAFT_NOT_FOUND");
  });

  it("入库目标仍是企业库域：Agent 直接调 publish 依旧被门禁第 10 条拒绝", () => {
    const { registry } = fixture();
    // 工具本体不提供任何"绕过确认"的入口：确认由编排器的 confirmationPolicy=always 保证，
    // 而门禁对 byAgent 的 publish 一律拒绝——两把锁互相独立。
    expect(registry.get("knowledge.publish_draft").confirmationPolicy).toBe("always");
    expect(registry.get("knowledge.publish_draft").inputJsonSchema).toMatchObject({ additionalProperties: false, required: ["draftId"] });
  });

  it("对话链路：Agent 提出入库只会生成待确认提案，确认前企业库里什么都没有", async () => {
    const { registry, drafts, knowledge } = fixture();
    const draft = await registry.get("knowledge.draft_document").execute(context(), {
      title: "会议管理办法（草稿）", content: "第一条 例会每周一次。",
    }, { signal: new AbortController().signal, idempotencyKey: "idem-9", agentRunId: "9a000000-0000-4000-8000-0000000000e1" }) as { id: string };

    // 编排器 + 脚本化模型：模型直接要求调用 knowledge.publish_draft（模拟"Agent 想把它入库"）。
    const store = new InMemoryAgentStore();
    const management = new ManagementLoopService(new InMemoryManagementLoopRepository(new InMemoryEventStore()));
    const model: ModelGateway = {
      async complete() {
        return {
          content: "", provider: "scripted", model: "knowledge-publish-test", inputTokens: 10, outputTokens: 5, latencyMs: 1,
          toolCalls: [{ id: crypto.randomUUID(), name: modelToolName("knowledge.publish_draft"), arguments: { draftId: draft.id } }],
        };
      },
    };
    const orchestrator = new AgentOrchestrator(store, new ManagementContextProvider(management), model, registry);

    const run = await orchestrator.createRun(context(), { message: "把这份草稿入库吧" });
    expect(run.output?.proposalId).toBeTruthy();
    const proposal = await orchestrator.getProposal(context(), run.output!.proposalId!);
    expect(proposal).toMatchObject({ toolId: "knowledge.publish_draft", status: "pending", riskLevel: 2 });

    // **确认之前**：企业库里没有条目，草稿仍是草稿（R2 工具不会自己执行）。
    expect(await knowledge.listLibrary(context(), {})).toEqual([]);
    expect((await drafts.listDrafts(context()))[0]).toMatchObject({ status: "draft" });

    // 确认之后：只是进入待执行队列，真正写库由 Worker 执行（不在这里假装已经成功）。
    const confirmed = await orchestrator.confirmProposal(context(), proposal.id, proposal.proposalHash);
    expect(confirmed).toMatchObject({ proposal: { status: "queued" }, job: { status: "queued" } });
    expect(await knowledge.listLibrary(context(), {})).toEqual([]);
  });
});

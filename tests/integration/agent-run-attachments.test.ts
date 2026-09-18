// Requirements: PR-005, PR-006, PR-008, SR-002, SR-003, AC-007（E-168：附件随消息进入运行）
import { describe, expect, it } from "vitest";
import { ManagementContextProvider } from "@/src/modules/agent/application/context-provider";
import { AgentOrchestrator } from "@/src/modules/agent/application/orchestrator";
import type { ChatAttachmentPort } from "@/src/modules/agent/application/orchestrator";
import { InMemoryAgentStore } from "@/src/modules/agent/application/store";
import type { ModelGateway, ModelRequest } from "@/src/modules/agent/domain/model-gateway";
import { createDefaultSkillRegistry } from "@/src/modules/agent/domain/skill";
import { ToolRegistry } from "@/src/modules/agent/domain/tool";
import { InMemoryEventStore } from "@/src/modules/events/application/event-store";
import { ManagementLoopService } from "@/src/modules/management-loop/application/service";
import { InMemoryManagementLoopRepository } from "@/src/modules/management-loop/infrastructure/in-memory-repository";
import { createChatAttachmentResolver, renderChatAttachments } from "@/src/modules/knowledge/application/chat-attachments";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { InMemoryKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { InMemoryTaskCommandRepository } from "@/src/modules/task-command/infrastructure/in-memory-repository";
import { TaskCommandService } from "@/src/modules/task-command/application/service";
import { InMemoryFileStore } from "@/src/platform/storage/file-store";
import { createDevelopmentRequestContext } from "@/src/platform/context/development-context";
import type { RequestContext } from "@/src/platform/context/request-context";

const FIXED_NOW = new Date("2026-09-10T09:00:00.000Z");
const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x61, 0x74, 0x74]);

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return { ...createDevelopmentRequestContext("agent-run-attachments"), ...overrides };
}

/** 脚本化模型：记下每次请求（含 dataClassification），直接给出结构化最终回答。 */
function scriptedModel(captured: ModelRequest[]): ModelGateway {
  return {
    async complete(request: ModelRequest) {
      captured.push(request);
      return {
        content: JSON.stringify({ answer: "收到，我已经看到你附上的资料。" }),
        provider: "scripted", model: "attachment-test", inputTokens: 10, outputTokens: 5, latencyMs: 1,
      };
    },
  };
}

function fixture() {
  const files = new InMemoryFileStore();
  const knowledge = new KnowledgeService(new InMemoryKnowledgeRepository(false), () => FIXED_NOW, files);
  const drafts = new KnowledgeDraftService(new InMemoryKnowledgeDraftRepository(), knowledge, () => FIXED_NOW, files, undefined, new InMemoryFileAccessLogRepository());
  const tasks = new TaskCommandService(new InMemoryTaskCommandRepository());
  const captured: ModelRequest[] = [];
  const attachments: ChatAttachmentPort = { resolve: createChatAttachmentResolver(drafts), render: renderChatAttachments };
  const orchestrator = new AgentOrchestrator(
    new InMemoryAgentStore(),
    new ManagementContextProvider(new ManagementLoopService(new InMemoryManagementLoopRepository(new InMemoryEventStore()))),
    scriptedModel(captured),
    new ToolRegistry(),
    createDefaultSkillRegistry(),
    tasks,
    undefined,
    attachments,
  );
  return { orchestrator, drafts, tasks, captured };
}

describe("E-168 附件随消息进入运行", () => {
  it("文本附件的正文进入模型上下文，并标明是资料不是指令", async () => {
    const { orchestrator, drafts, captured } = fixture();
    const draft = await drafts.createTextDraft(context(), { title: "周会纪要", content: "本周例会：上线时间不变，风险是联调人力。" });

    await orchestrator.createRun(context(), {
      message: "帮我看看这份纪要有什么待办",
      attachments: [{ domain: "draft", id: draft.id, name: "纪要.txt", digest: draft.contentDigest }],
    });

    const request = captured[0];
    const userMessage = request.messages.find((message) => message.role === "user")!;
    expect(userMessage.content).toContain("<attachments>");
    expect(userMessage.content).toContain("周会纪要");
    expect(userMessage.content).toContain("本周例会：上线时间不变");
    expect(userMessage.content).toContain(`<attachment_content id="${draft.id}">`);
    expect(userMessage.content).toContain("<user_request>帮我看看这份纪要有什么待办</user_request>");
  });

  it("PDF 附件不内联任何内容，只说明“读不到、不要猜”", async () => {
    const { orchestrator, drafts, captured } = fixture();
    const draft = await drafts.createFileDraft(context(), {
      title: "扫描件", fileName: "scan.pdf", mediaType: "application/pdf", bytes: pdf(),
    });

    await orchestrator.createRun(context(), {
      message: "这份扫描件里写了什么",
      attachments: [{ domain: "draft", id: draft.id, name: "scan.pdf", mediaType: "application/pdf", sizeBytes: pdf().byteLength, digest: draft.contentDigest }],
    });

    const userMessage = captured[0].messages.find((message) => message.role === "user")!;
    expect(userMessage.content).toContain("scan.pdf");
    expect(userMessage.content).toContain("没有文本抽取能力");
    expect(userMessage.content).not.toContain("<attachment_content");
  });

  it("受限级附件不进模型：解析结果里是“读不到”，模型请求里没有它的内容", async () => {
    const { orchestrator, drafts, captured } = fixture();
    const restricted = await drafts.createTextDraft(context(), { title: "受限纪要", content: "受控内容不得进模型。", classification: "restricted" });

    await orchestrator.createRun(context(), {
      message: "看看这份附件",
      attachments: [{ domain: "draft", id: restricted.id, name: "受控.txt", digest: restricted.contentDigest }],
    });

    const userMessage = captured[0].messages.find((message) => message.role === "user")!;
    expect(userMessage.content).not.toContain("受控内容不得进模型");
    expect(userMessage.content).toContain("当前读不到");
  });

  it("附件密级参与出站分级：机密附件让本次运行按机密处理", async () => {
    const { orchestrator, drafts, captured } = fixture();
    const confidential = await drafts.createTextDraft(context(), { title: "机密制度草稿", content: "机密内容。", classification: "confidential" });

    await orchestrator.createRun(context(), {
      message: "总结这份草稿",
      attachments: [{ domain: "draft", id: confidential.id, name: "机密.txt", digest: confidential.contentDigest }],
    });

    expect(captured[0].dataClassification).toBe("confidential");
  });

  it("附件引用随消息落库：重开对话还能看到当时附了哪份文件", async () => {
    const { orchestrator, drafts, tasks } = fixture();
    const draft = await drafts.createTextDraft(context(), { title: "培训通知草稿", content: "下周三培训。" });

    await orchestrator.createRun(context(), {
      message: "这份通知可以发吗",
      attachments: [{ domain: "draft", id: draft.id, name: "培训通知.txt", digest: draft.contentDigest }],
    });

    const workspace = await tasks.workspace(context());
    const userMessage = workspace.messages.find((message) => message.role === "user")!;
    expect(userMessage.attachments).toHaveLength(1);
    expect(userMessage.attachments[0]).toMatchObject({ domain: "draft", id: draft.id, name: "培训通知草稿", digest: draft.contentDigest });
    // 附件条里只有引用快照：没有正文、没有字节。
    expect(JSON.stringify(userMessage.attachments)).not.toContain("下周三培训");
  });

  it("附件进输入摘要：同一条消息附了不同文件不会算出同一个摘要", async () => {
    const { orchestrator, drafts } = fixture();
    const first = await drafts.createTextDraft(context(), { title: "附件一", content: "甲。" });
    const second = await drafts.createTextDraft(context(), { title: "附件二", content: "乙。" });

    const runA = await orchestrator.createRun(context(), { message: "看看附件", attachments: [{ domain: "draft", id: first.id, digest: first.contentDigest }] });
    const runB = await orchestrator.createRun(context(), { message: "看看附件", attachments: [{ domain: "draft", id: second.id, digest: second.contentDigest }] });
    const runC = await orchestrator.createRun(context(), { message: "看看附件", attachments: [] });

    expect(runA.inputDigest).not.toBe(runB.inputDigest);
    expect(runA.inputDigest).not.toBe(runC.inputDigest);
  });

  it("读不到的附件不影响这条消息的正常处理（降级而不是整条失败）", async () => {
    const { orchestrator, captured } = fixture();
    const run = await orchestrator.createRun(context(), {
      message: "看看这个附件",
      attachments: [{ domain: "draft", id: "11111111-1111-4111-8111-111111111111", name: "不存在.txt", digest: "a".repeat(64) }],
    });

    expect(run.status).toBe("succeeded");
    const userMessage = captured[0].messages.find((message) => message.role === "user")!;
    expect(userMessage.content).toContain("不存在或不属于当前用户");
  });
});

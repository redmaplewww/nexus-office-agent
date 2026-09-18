// Requirements: PR-005, PR-006, PR-009, MR-050, AR-012, SR-003, AC-007
import { describe, expect, it } from "vitest";
import { getAgentToolRegistry } from "@/src/modules/agent/runtime";
import { createDefaultSkillRegistry } from "@/src/modules/agent/domain/skill";
import { createDevelopmentRequestContext } from "@/src/platform/context/development-context";

describe("unified office Agent capability registry", () => {
  it("exposes enterprise read paths and durable memory through Skills instead of a keyword router", () => {
    const tools = getAgentToolRegistry().available(createDevelopmentRequestContext("office-tool-registry"));
    const ids = tools.map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining([
      "memory.recall", "memory.remember", "office.read_governance_workspace", "office.read_enterprise_intelligence",
      "office.prepare_operating_insight", "knowledge.search", "meeting.prepare", "workflow.read_snapshot", "workflow.pre_review",
    ]));
    expect(ids).not.toContain("admin.assign_role");
    const skills = createDefaultSkillRegistry().list();
    expect(skills.find(({ id }) => id === "enterprise-memory")?.toolIds).toEqual(["memory.recall", "memory.remember"]);
    expect(skills.find(({ id }) => id === "meeting-preparation")?.toolIds).toContain("meeting.prepare");
    expect(skills.find(({ id }) => id === "process-assistance")?.toolIds).toContain("workflow.pre_review");
  });

  it("E-165：信息库的读与起草工具真的接到了运行时（不是只注册在测试里）", () => {
    const manager = createDevelopmentRequestContext("office-tool-registry-files");
    const ids = getAgentToolRegistry().available(manager).map(({ id }) => id);
    expect(ids).toEqual(expect.arrayContaining([
      "knowledge.list_library", "knowledge.read_document_text", "knowledge.draft_document", "knowledge.publish_draft",
    ]));

    // 只有读权限的身份拿不到起草与入库工具；完全没有 document 权限的身份四个都拿不到。
    const reader = { ...manager, permissions: ["document:read"] };
    const readerIds = getAgentToolRegistry().available(reader).map(({ id }) => id);
    expect(readerIds).toEqual(expect.arrayContaining(["knowledge.list_library", "knowledge.read_document_text"]));
    expect(readerIds).not.toContain("knowledge.draft_document");
    expect(readerIds).not.toContain("knowledge.publish_draft");

    const nobody = { ...manager, permissions: [] };
    const nobodyIds = getAgentToolRegistry().available(nobody).map(({ id }) => id);
    expect(nobodyIds.filter((id) => id.startsWith("knowledge."))).toEqual([]);
    expect(createDefaultSkillRegistry().forTool("knowledge.draft_document")?.id).toBe("knowledge-collaboration");
    expect(createDefaultSkillRegistry().forTool("knowledge.publish_draft")?.id).toBe("knowledge-collaboration");
  });
});

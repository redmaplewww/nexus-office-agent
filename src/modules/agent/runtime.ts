import { ManagementContextProvider } from "@/src/modules/agent/application/context-provider";
import { registerManagementTools } from "@/src/modules/agent/application/management-tools";
import { registerKnowledgeFileTools } from "@/src/modules/agent/application/knowledge-file-tools";
import { AgentOrchestrator } from "@/src/modules/agent/application/orchestrator";
import { InMemoryAgentStore } from "@/src/modules/agent/application/store";
import type { AgentStore } from "@/src/modules/agent/application/store";
import { PostgresAgentStore } from "@/src/modules/agent/infrastructure/postgres-agent-store";
import { OpenAICompatibleModelGateway, UnavailableModelGateway, type ModelGateway } from "@/src/modules/agent/domain/model-gateway";
import { ToolRegistry } from "@/src/modules/agent/domain/tool";
import { createDefaultSkillRegistry, type SkillRegistry } from "@/src/modules/agent/domain/skill";
import { getManagementLoopService } from "@/src/modules/management-loop/runtime";
import { getTaskCommandService } from "@/src/modules/task-command/runtime";
import { registerTaskCommandTools } from "@/src/modules/task-command/application/agent-tools";
import { registerWecomAccessControlTools, registerWecomApplicationMessageTools } from "@/src/modules/integration/application/wecom-agent-tools";
import { getWecomAccessControlService, getWecomApplicationMessageService } from "@/src/modules/integration/runtime";
import { createPostgresDatabase } from "@/src/platform/database/postgres";
import { getAgentMemoryService } from "@/src/modules/agent-memory/runtime";
import { registerAgentMemoryTools } from "@/src/modules/agent-memory/application/agent-tools";
import { registerOfficeReadTools } from "@/src/modules/agent/application/office-read-tools";
import { TaskDraftService } from "@/src/modules/agent/application/task-draft";
import { registerTaskDraftTools } from "@/src/modules/agent/application/task-draft-tools";
import { registerMemberDirectoryTools } from "@/src/modules/organization/application/member-directory-agent-tools";
import { getMemberDirectoryService } from "@/src/modules/organization/runtime";
import { getEnterpriseGovernanceService } from "@/src/modules/enterprise-governance/runtime";
import { getEnterpriseIntelligenceService } from "@/src/modules/enterprise-intelligence/runtime";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { moduleRuntime } from "@/src/platform/runtime/module-runtime";

type AgentRuntimeBundle = {
  orchestrator: AgentOrchestrator;
  tools: ToolRegistry;
  skills: SkillRegistry;
  store: AgentStore;
  taskDraft: TaskDraftService;
};

const runtimeGeneration = Symbol("agent");

export function createRuntimeModelGateway(): ModelGateway {
  if (process.env.NEXUS_MODEL_MODE === "disabled") return new UnavailableModelGateway();
  const apiKey = process.env.OPENAI_API_KEY || process.env.LLM_API_KEY;
  const baseUrl = process.env.OPENAI_BASE_URL || process.env.LLM_BASE_URL;
  const model = process.env.OPENAI_MODEL || process.env.LLM_MODEL;
  return apiKey && baseUrl && model
    ? new OpenAICompatibleModelGateway(apiKey, baseUrl, model)
    : new UnavailableModelGateway();
}

function buildAgentRuntime(): AgentRuntimeBundle {
  const management = getManagementLoopService();
  const taskCommand = getTaskCommandService();
  const memory = getAgentMemoryService();
  const tools = new ToolRegistry();
  registerManagementTools(tools, management);
  registerAgentMemoryTools(tools, memory);
  const governanceWorkspace = getGovernanceRuntime();
  registerOfficeReadTools(tools, {
    governance: getEnterpriseGovernanceService(), intelligence: getEnterpriseIntelligenceService(),
    knowledge: governanceWorkspace.knowledge, meetings: governanceWorkspace.meetings, workflow: governanceWorkspace.workflow,
  });
  // E-165：企业信息库的读与起草（草稿区）接到工作会话 Agent 上。
  registerKnowledgeFileTools(tools, { knowledge: governanceWorkspace.knowledge, drafts: governanceWorkspace.drafts });
  registerTaskCommandTools(tools, taskCommand);
  registerMemberDirectoryTools(tools, getMemberDirectoryService());
  registerWecomAccessControlTools(tools, getWecomAccessControlService());
  registerWecomApplicationMessageTools(tools, getWecomApplicationMessageService());
  const skills = createDefaultSkillRegistry();
  const store = process.env.DATABASE_URL
    ? new PostgresAgentStore(createPostgresDatabase(process.env.DATABASE_URL))
    : new InMemoryAgentStore();
  const model = createRuntimeModelGateway();
  const taskDraft = new TaskDraftService(model);
  registerTaskDraftTools(tools, taskDraft);
  const orchestrator = new AgentOrchestrator(
    store,
    new ManagementContextProvider(management, taskCommand, memory),
    model,
    tools,
    skills,
    taskCommand,
    memory,
  );
  return { orchestrator, tools, skills, store, taskDraft };
}

export function getAgentRuntime(): AgentRuntimeBundle {
  return moduleRuntime("agent", runtimeGeneration, buildAgentRuntime);
}

export function getAgentOrchestrator(): AgentOrchestrator {
  return getAgentRuntime().orchestrator;
}

export function getAgentToolRegistry(): ToolRegistry {
  return getAgentRuntime().tools;
}

/** P5：纪要→任务草稿服务（只产草稿，发布仍走 task-command 的正式接口）。 */
export function getTaskDraftService(): TaskDraftService {
  return getAgentRuntime().taskDraft;
}

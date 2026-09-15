import { MeetingService } from "@/src/modules/collaboration/application/meeting-service";
import { getDevelopmentMeetingRepository } from "@/src/modules/collaboration/infrastructure/in-memory-meeting-repository";
import { PostgresMeetingRepository } from "@/src/modules/collaboration/infrastructure/postgres-meeting-repository";
import { InMemoryEventStore } from "@/src/modules/events/application/event-store";
import { PostgresEventStore } from "@/src/modules/events/infrastructure/postgres-event-store";
import { KnowledgeDraftService } from "@/src/modules/knowledge/application/draft-service";
import { KnowledgeService } from "@/src/modules/knowledge/application/service";
import { getDevelopmentKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/in-memory-repository";
import { InMemoryKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/in-memory-draft-repository";
import { InMemoryFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/in-memory-access-log-repository";
import { PostgresKnowledgeDraftRepository } from "@/src/modules/knowledge/infrastructure/postgres-draft-repository";
import { PostgresFileAccessLogRepository } from "@/src/modules/knowledge/infrastructure/postgres-access-log-repository";
import { PostgresKnowledgeRepository } from "@/src/modules/knowledge/infrastructure/postgres-repository";
import { getManagementLoopService } from "@/src/modules/management-loop/runtime";
import { WorkflowService } from "@/src/modules/workflow/application/service";
import { getDevelopmentWorkflowRepository } from "@/src/modules/workflow/infrastructure/in-memory-repository";
import { PostgresWorkflowRepository } from "@/src/modules/workflow/infrastructure/postgres-repository";
import { createPostgresDatabase } from "@/src/platform/database/postgres";
import { createFileObjectStore } from "@/src/platform/storage/file-store";
import { moduleRuntime } from "@/src/platform/runtime/module-runtime";

type GovernanceRuntime = {
  workflow: WorkflowService;
  knowledge: KnowledgeService;
  /** 草稿区（E-164）：Agent 起草 → 人确认 → 入库的服务端落点。 */
  drafts: KnowledgeDraftService;
  meetings: MeetingService;
};

const runtimeGeneration = Symbol("governance-workspace");

export function getGovernanceRuntime(): GovernanceRuntime {
  return moduleRuntime("governance-workspace", runtimeGeneration, () => {
    if (process.env.DATABASE_URL) {
      const database = createPostgresDatabase(process.env.DATABASE_URL);
      // 访问账本与知识服务共用同一个数据库连接：文件访问与业务事实落在同一个租户事务语义里。
      const accessLog = new PostgresFileAccessLogRepository(database);
      const files = createFileObjectStore();
      const knowledge = new KnowledgeService(new PostgresKnowledgeRepository(database), () => new Date(), files, undefined, accessLog);
      return {
        workflow: new WorkflowService(new PostgresWorkflowRepository(database), new PostgresEventStore(database)),
        knowledge,
        drafts: new KnowledgeDraftService(new PostgresKnowledgeDraftRepository(database), knowledge, () => new Date(), files, undefined, accessLog),
        meetings: new MeetingService(new PostgresMeetingRepository(database), getManagementLoopService(), knowledge, new PostgresEventStore(database)),
      };
    }
    const events = new InMemoryEventStore();
    const accessLog = new InMemoryFileAccessLogRepository();
    const files = createFileObjectStore();
    const knowledge = new KnowledgeService(getDevelopmentKnowledgeRepository(), () => new Date(), files, undefined, accessLog);
    return {
      workflow: new WorkflowService(getDevelopmentWorkflowRepository(), events),
      knowledge,
      drafts: new KnowledgeDraftService(new InMemoryKnowledgeDraftRepository(), knowledge, () => new Date(), files, undefined, accessLog),
      meetings: new MeetingService(getDevelopmentMeetingRepository(), getManagementLoopService(), knowledge, events),
    };
  });
}

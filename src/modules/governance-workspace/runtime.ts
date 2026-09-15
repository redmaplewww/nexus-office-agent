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
import { DEFAULT_TENANT_QUOTA_BYTES } from "@/src/modules/knowledge/domain/file-access";

/**
 * 每租户文件配额（E-169）：`NEXUS_FILE_QUOTA_GB`。
 *
 * 只有一个映射点，避免同一个人人都能读的环境变量在不同模块里被解释成不同数字。
 * 解析不出来（空/负数/非数字）时取默认 5GB，而不是抛错——配额是运营约束不是安全边界，
 * 配错了应当退化成"按默认来"而不是让整个信息库起不来。显式写 `0` 表示不限制。
 */
export function resolveTenantQuotaBytes(env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env): number | undefined {
  const raw = env.NEXUS_FILE_QUOTA_GB?.trim();
  if (!raw) return DEFAULT_TENANT_QUOTA_BYTES;
  const gb = Number(raw);
  if (!Number.isFinite(gb) || gb < 0) return DEFAULT_TENANT_QUOTA_BYTES;
  if (gb === 0) return undefined;
  return Math.floor(gb * 1024 * 1024 * 1024);
}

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
      // E-169：每租户文件配额（正式条目 + 草稿区共用）。环境变量是唯一的映射点，
      // 未配置时沿用默认 5GB；`0`/负数/非数字表示"不限制"（失败关闭的方向是"不管"而不是"全禁"）。
      const quotaBytes = resolveTenantQuotaBytes(process.env);
      const knowledge = new KnowledgeService(new PostgresKnowledgeRepository(database), () => new Date(), files, undefined, accessLog)
        .withQuotaBytes(quotaBytes);
      return {
        workflow: new WorkflowService(new PostgresWorkflowRepository(database), new PostgresEventStore(database)),
        knowledge,
        drafts: new KnowledgeDraftService(new PostgresKnowledgeDraftRepository(database), knowledge, () => new Date(), files, undefined, accessLog)
          .withQuotaBytes(quotaBytes),
        meetings: new MeetingService(new PostgresMeetingRepository(database), getManagementLoopService(), knowledge, new PostgresEventStore(database)),
      };
    }
    const events = new InMemoryEventStore();
    const accessLog = new InMemoryFileAccessLogRepository();
    const files = createFileObjectStore();
    const quotaBytes = resolveTenantQuotaBytes(process.env);
    const knowledge = new KnowledgeService(getDevelopmentKnowledgeRepository(), () => new Date(), files, undefined, accessLog)
      .withQuotaBytes(quotaBytes);
    return {
      workflow: new WorkflowService(getDevelopmentWorkflowRepository(), events),
      knowledge,
      drafts: new KnowledgeDraftService(new InMemoryKnowledgeDraftRepository(), knowledge, () => new Date(), files, undefined, accessLog)
        .withQuotaBytes(quotaBytes),
      meetings: new MeetingService(getDevelopmentMeetingRepository(), getManagementLoopService(), knowledge, events),
    };
  });
}

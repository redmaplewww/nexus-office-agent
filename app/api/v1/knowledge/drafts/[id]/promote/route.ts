import { NextResponse } from "next/server";
import { resolveActorApplicability } from "@/src/modules/knowledge/application/actor-applicability";
import { promoteDraftSchema } from "@/src/modules/knowledge/application/file-schemas";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse, parseJson } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/**
 * 草稿入库（E-164）：**这一下就是"人工确认"**。
 *
 * 顺序与边界：
 * 1. 门禁对目标 `library` 域的 `publish` 判定必然是 `ask`，因此 `confirmed !== true` 一律
 *    `DRAFT_CONFIRMATION_REQUIRED`——没有确认标志就没有正式条目；
 * 2. 适用范围按**确认人**解析后传入（机密/受限条目要命中适用范围），与下载/详情的口径一致；
 * 3. 成功后草稿状态置为 `promoted` 并留下 `promotedDocumentId`，同一条草稿不能入库两次。
 */
export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await resolveRequestContext(request);
    const input = promoteDraftSchema.parse(await parseJson(request));
    const actor = await resolveActorApplicability(context);
    const result = await getGovernanceRuntime().drafts.promoteDraft(context, id, {
      confirmed: input.confirmed,
      confirmationRef: input.confirmationRef,
      agentIndexingAllowed: input.agentIndexingAllowed,
      effectiveAt: input.effectiveAt,
      expiresAt: input.expiresAt,
      applicability: actor,
    });
    return NextResponse.json({
      data: { draft: result.draft, documentId: result.documentId, version: result.version, kind: result.kind },
      meta: { traceId: context.traceId },
    });
  } catch (error) { return applicationErrorResponse(error); }
}

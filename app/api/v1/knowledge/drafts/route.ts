import { NextResponse } from "next/server";
import { createDraftSchema, listDraftsQuerySchema } from "@/src/modules/knowledge/application/file-schemas";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse, parseJson } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/**
 * 草稿区（E-164）：Agent 或人产出的"还没成为企业依据"的东西。
 *
 * 这两个入口只做**草稿**：不会有任何一条正式条目因为调用它们而出现。要让它成为正式依据，
 * 必须走 `/drafts/:id/promote` 并带上人工确认（`confirmed: true`）。
 *
 * 列表刻意**不返回整篇正文**（只给长度与预览）：草稿正文可能有 20 万字，列表接口不该把它们
 * 全搬到客户端；要看正文走 `/drafts/:id`。
 */
export async function GET(request: Request) {
  try {
    const context = await resolveRequestContext(request);
    const url = new URL(request.url);
    const query = listDraftsQuerySchema.parse({
      status: url.searchParams.get("status") ?? undefined,
      limit: url.searchParams.get("limit") ?? undefined,
    });
    const drafts = await getGovernanceRuntime().drafts.listDrafts(context, { status: query.status, limit: query.limit });
    return NextResponse.json({
      data: {
        drafts: drafts.map((draft) => ({
          id: draft.id, title: draft.title, kind: draft.kind, category: draft.category,
          classification: draft.classification, status: draft.status, summary: draft.summary,
          fileName: draft.fileName, mediaType: draft.mediaType, sizeBytes: draft.sizeBytes,
          contentLength: draft.content?.length ?? 0,
          contentPreview: draft.kind === "text" ? (draft.content ?? "").slice(0, 200) : undefined,
          expiresAt: draft.expiresAt, createdAt: draft.createdAt,
          promotedDocumentId: draft.promotedDocumentId, runId: draft.runId,
        })),
      },
      meta: { traceId: context.traceId, count: drafts.length },
    });
  } catch (error) { return applicationErrorResponse(error); }
}

/** 建一份**文本型**草稿；文件型草稿走 `/drafts/files`（multipart）。 */
export async function POST(request: Request) {
  try {
    const context = await resolveRequestContext(request);
    const input = createDraftSchema.parse(await parseJson(request));
    const draft = await getGovernanceRuntime().drafts.createTextDraft(context, input);
    return NextResponse.json({
      data: {
        draft: { ...draft, content: undefined, contentLength: draft.content?.length ?? 0 },
        notice: "草稿只有你自己可见、不进入检索，到期后自动清理；要成为企业正式条目需要用 /drafts/:id/promote 并确认。",
      },
      meta: { traceId: context.traceId },
    }, { status: 201 });
  } catch (error) { return applicationErrorResponse(error); }
}

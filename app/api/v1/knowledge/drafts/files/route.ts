import { NextResponse } from "next/server";
import { splitList } from "@/src/modules/knowledge/application/file-schemas";
import { parseDraftFileUpload } from "@/src/modules/knowledge/application/file-upload";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/**
 * 上传一份**文件型**草稿（E-164）：字节进对象存储、元数据进草稿表，**不进企业库**。
 *
 * 用途与正式上传的区别：这是"先把材料放着，等人确认了再入库"的入口（例如 Agent 生成的文件、
 * 或同事先把扫描件放上来等人核对分类与密级）。它与文本草稿共用同一套 TTL 与清理规则。
 */
export async function POST(request: Request) {
  try {
    const context = await resolveRequestContext(request);
    if (!(request.headers.get("content-type") ?? "").includes("multipart/form-data")) throw new Error("DOCUMENT_UPLOAD_REQUIRES_MULTIPART");
    const upload = await parseDraftFileUpload(request);
    const draft = await getGovernanceRuntime().drafts.createFileDraft(context, {
      title: upload.metadata.title,
      category: upload.metadata.category,
      classification: upload.metadata.classification,
      summary: upload.metadata.summary,
      sourceRef: upload.metadata.sourceRef,
      ttlMs: upload.metadata.ttlMs,
      scope: {
        allowedUserIds: splitList(upload.metadata.allowedUserIds),
        allowedRoleCodes: splitList(upload.metadata.allowedRoleCodes),
        projectIds: splitList(upload.metadata.projectIds),
        allowedOrgUnitIds: splitList(upload.metadata.allowedOrgUnitIds),
        allowedPositionNames: splitList(upload.metadata.allowedPositionNames),
      },
      fileName: upload.fileName,
      mediaType: upload.mediaType,
      bytes: upload.bytes,
    });
    return NextResponse.json({
      data: {
        draft,
        notice: "草稿只有你自己可见、不进入检索，到期后自动清理；要成为企业正式条目需要用 /drafts/:id/promote 并确认。",
      },
      meta: { traceId: context.traceId },
    }, { status: 201 });
  } catch (error) { return applicationErrorResponse(error); }
}

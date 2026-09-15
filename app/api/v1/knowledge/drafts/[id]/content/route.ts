import { resolveActorApplicability } from "@/src/modules/knowledge/application/actor-applicability";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/** RFC 5987 文件名：中文文件名不能直接塞进 header（与正式条目下载同一套处理）。 */
function contentDisposition(fileName: string, inline: boolean): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `${inline ? "inline" : "attachment"}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

/**
 * 下载文件型**草稿**的字节（E-164）。
 *
 * 与正式条目的下载走同一套判定（草稿域只对生成者可见），并且**再次校验摘要**：
 * 内容寻址的引用对不上就拒绝返回内容，而不是把可能被篡改的字节交出去。
 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const context = await resolveRequestContext(request);
    const { id } = await params;
    const actor = await resolveActorApplicability(context);
    const { draft, bytes } = await getGovernanceRuntime().drafts.readDraft(context, id, { applicability: actor });
    if (!bytes || !draft.fileName || !draft.mediaType) throw new Error("DOCUMENT_FILE_UNAVAILABLE");
    const inline = new URL(request.url).searchParams.get("inline") === "1";
    return new Response(bytes as unknown as BodyInit, {
      status: 200,
      headers: {
        "content-type": draft.mediaType,
        "content-length": String(bytes.byteLength),
        "content-disposition": contentDisposition(draft.fileName, inline),
        "x-content-digest": draft.contentDigest,
        "x-draft-id": draft.id,
        "cache-control": "private, no-store",
      },
    });
  } catch (error) { return applicationErrorResponse(error); }
}

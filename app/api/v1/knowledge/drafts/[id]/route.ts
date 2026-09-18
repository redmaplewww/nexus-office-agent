import { NextResponse } from "next/server";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/** 草稿详情（E-164）：文本型返回正文，文件型返回元数据（字节走 `/content`）。 */
export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await resolveRequestContext(request);
    const { draft, text } = await getGovernanceRuntime().drafts.readDraft(context, id);
    return NextResponse.json({
      data: {
        draft: { ...draft, content: undefined },
        text, contentLength: draft.content?.length ?? 0,
        // 明确告诉调用方"这是草稿、不是企业正式依据"，避免界面把它当已发布文件展示。
        notice: "这是草稿：只在生成者可见范围内存在，未成为企业正式依据。",
      },
      meta: { traceId: context.traceId },
    });
  } catch (error) { return applicationErrorResponse(error); }
}

/** 丢弃草稿：状态置为 discarded（保留痕迹，便于解释"它去哪了"）。 */
export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const context = await resolveRequestContext(request);
    const draft = await getGovernanceRuntime().drafts.discardDraft(context, id);
    return NextResponse.json({ data: { draft }, meta: { traceId: context.traceId } });
  } catch (error) { return applicationErrorResponse(error); }
}

import { NextResponse } from "next/server";
import { getGovernanceRuntime } from "@/src/modules/governance-workspace/runtime";
import { resolveRequestContext } from "@/src/platform/context/resolve-request-context";
import { applicationErrorResponse } from "@/src/platform/http/api-response";

export const dynamic = "force-dynamic";

/**
 * 文件配额用量（E-169）：给人看"这个租户的文件空间用了多少、还剩多少"。
 *
 * 为什么单独一个入口而不是塞进每个响应：配额是**低频的背景信息**（上传前看一眼），
 * 而列表/详情是高频接口，把统计查询挂在它们上面等于每次翻页都做一次全表 SUM。
 *
 * 刻意**只读**：这里没有任何"调整配额"的能力——配额由部署配置决定（`NEXUS_FILE_QUOTA_GB`），
 * 不该在运行时被某个界面上的按钮改掉。
 */
export async function GET(request: Request) {
  try {
    const context = await resolveRequestContext(request);
    const { drafts } = getGovernanceRuntime();
    const usage = await drafts.quotaUsage(context);
    return NextResponse.json({
      data: {
        // 正式条目（对象存储里的文件字节）与草稿区分别列出：
        // 人看到"配额快满了"时，要能判断是该归档历史版本还是去清过期草稿。
        libraryUsedBytes: usage.libraryUsedBytes,
        draftUsedBytes: usage.draftUsedBytes,
        usedBytes: usage.libraryUsedBytes + usage.draftUsedBytes,
        quotaBytes: usage.quotaBytes,
        remainingBytes: usage.remainingBytes,
        // 未配置上限时明确说"不限制"，而不是让前端拿 null 去猜。
        unlimited: usage.quotaBytes === null,
      },
      meta: { traceId: context.traceId },
    });
  } catch (error) { return applicationErrorResponse(error); }
}

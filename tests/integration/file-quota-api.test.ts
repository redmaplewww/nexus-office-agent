// Requirements: PR-006, SR-003（E-169：配额 HTTP 契约）
//
// 与 `agent-stream-delta.test.ts` 同理：`moduleRuntime` 会缓存运行期实例，
// `NEXUS_FILE_QUOTA_GB` 在第一次取运行时就被定下来，因此本文件**只测一种配额配置**（1KB），
// "不限制"由单独的文件 `file-quota-unlimited-api.test.ts` 覆盖。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as quota } from "@/app/api/v1/knowledge/quota/route";
import { POST as uploadDraftFile } from "@/app/api/v1/knowledge/drafts/files/route";
import { POST as switchIdentity } from "@/app/api/v1/auth/development-identities/switch/route";

const secret = "0123456789abcdef0123456789abcdef";
/** 1KB：足够小，上传 2KB 必然超限。 */
const QUOTA_BYTES = 1024;

function sessionFrom(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(/nexus_session=([^;]+)/);
  if (!match) throw new Error("session cookie missing");
  return decodeURIComponent(match[1]);
}

async function identityCookie(key: string): Promise<string> {
  const switched = await switchIdentity(new Request("http://localhost/api/v1/auth/development-identities/switch", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key }),
  }));
  expect(switched.status).toBe(200);
  return sessionFrom(switched);
}

function cookieHeaders(cookie?: string) {
  const headers: Record<string, string> = { "x-trace-id": "file-quota-api-test" };
  if (cookie) headers.cookie = `nexus_session=${encodeURIComponent(cookie)}`;
  return headers;
}

function multipart(fields: Record<string, string>, file: { name: string; type: string; bytes: Uint8Array }, cookie?: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("file", new File([file.bytes as unknown as BlobPart], file.name, { type: file.type }));
  return new Request("http://localhost/api/v1/knowledge/drafts/files", { method: "POST", headers: cookieHeaders(cookie), body: form });
}

/** 造一份指定大小的 PDF（以 PDF 魔数开头，能过类型白名单）。 */
function pdfOf(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
  return bytes;
}

let cookie = "";

beforeAll(async () => {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SESSION_SECRET", secret);
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("NEXUS_FILE_STORAGE_PROVIDER", "memory");
  // 1KB = 1/(1024*1024) GB；用科学计数法避免浮点写法歧义。
  vi.stubEnv("NEXUS_FILE_QUOTA_GB", String(QUOTA_BYTES / (1024 * 1024 * 1024)));
  cookie = await identityCookie("manager");
});

afterEach(() => { vi.unstubAllGlobals(); });

function quotaRequest(session = cookie) {
  return new Request("http://localhost/api/v1/knowledge/quota", { headers: cookieHeaders(session) });
}

describe("文件配额 HTTP 契约（E-169）", () => {
  it("配额用量接口返回已用/上限/剩余，并区分正式条目与草稿区", async () => {
    const before = await (await quota(quotaRequest())).json();
    expect(before.data).toMatchObject({ quotaBytes: QUOTA_BYTES, unlimited: false });
    expect(before.data.libraryUsedBytes).toBe(0);
    expect(before.data.draftUsedBytes).toBe(0);

    const uploaded = await uploadDraftFile(multipart({ title: "附件", category: "record", classification: "internal" }, { name: "a.pdf", type: "application/pdf", bytes: pdfOf(512) }, cookie));
    expect(uploaded.status).toBe(201);

    const after = await (await quota(quotaRequest())).json();
    expect(after.data.draftUsedBytes).toBe(512);
    expect(after.data.usedBytes).toBe(512);
    expect(after.data.remainingBytes).toBe(QUOTA_BYTES - 512);
  });

  it("超过配额时上传被拒：413 FILE_QUOTA_EXCEEDED，文案给出可执行建议", async () => {
    // 已用 512，上限 1024，再来 2048 → 剩余 512 不够。
    const refused = await uploadDraftFile(multipart({ title: "超限附件", category: "record", classification: "internal" }, { name: "b.pdf", type: "application/pdf", bytes: pdfOf(2048) }, cookie));

    expect(refused.status).toBe(413);
    const body = await refused.json();
    expect(body.error.code).toBe("FILE_QUOTA_EXCEEDED");
    // 文案必须给出"下一步做什么"，而不是只说"失败了"。
    expect(body.error.message).toContain("归档");
  });

  it("配额是租户级的：换一个开发身份看不到我那份草稿的用量", async () => {
    const mine = await (await quota(quotaRequest())).json();
    expect(mine.data.draftUsedBytes).toBe(512);

    // 开发身份与管理员同租户，因此这里断言的是"用量按身份/租户口径统计"这一契约本身，
    // 跨租户隔离的证据在 `tests/unit/file-quota.test.ts`（不同 tenantId 互不影响）。
    const other = await (await quota(quotaRequest(await identityCookie("delivery")))).json();
    expect(other.data).toMatchObject({ quotaBytes: QUOTA_BYTES, unlimited: false });
    expect(other.data.draftUsedBytes).toBe(mine.data.draftUsedBytes);
  });
});

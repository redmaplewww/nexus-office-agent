// Requirements: PR-006, SR-003（E-169：未配置配额时明确说"不限制"）
//
// 独占一个文件的原因同 `file-quota-api.test.ts`：`moduleRuntime` 缓存运行期实例，
// `NEXUS_FILE_QUOTA_GB=0`（不限制）必须在第一次取运行时就生效，不能被上一个文件污染。
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as quota } from "@/app/api/v1/knowledge/quota/route";
import { POST as uploadDraftFile } from "@/app/api/v1/knowledge/drafts/files/route";
import { POST as switchIdentity } from "@/app/api/v1/auth/development-identities/switch/route";

const secret = "0123456789abcdef0123456789abcdef";

function sessionFrom(response: Response): string {
  const header = response.headers.get("set-cookie") ?? "";
  const match = header.match(/nexus_session=([^;]+)/);
  if (!match) throw new Error("session cookie missing");
  return decodeURIComponent(match[1]);
}

function cookieHeaders(cookie?: string) {
  const headers: Record<string, string> = { "x-trace-id": "file-quota-unlimited-test" };
  if (cookie) headers.cookie = `nexus_session=${encodeURIComponent(cookie)}`;
  return headers;
}

function multipart(fields: Record<string, string>, file: { name: string; type: string; bytes: Uint8Array }, cookie?: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("file", new File([file.bytes as unknown as BlobPart], file.name, { type: file.type }));
  return new Request("http://localhost/api/v1/knowledge/drafts/files", { method: "POST", headers: cookieHeaders(cookie), body: form });
}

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
  vi.stubEnv("NEXUS_FILE_QUOTA_GB", "0");
  const switched = await switchIdentity(new Request("http://localhost/api/v1/auth/development-identities/switch", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key: "manager" }),
  }));
  cookie = sessionFrom(switched);
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("文件配额：不限制（E-169）", () => {
  it("NEXUS_FILE_QUOTA_GB=0 时接口明确说 unlimited，且上传不受配额约束", async () => {
    const before = await (await quota(new Request("http://localhost/api/v1/knowledge/quota", { headers: cookieHeaders(cookie) }))).json();
    expect(before.data).toMatchObject({ quotaBytes: null, remainingBytes: null, unlimited: true });

    // 64KB 远超"配额"为 0 的想象空间；关键是有 unlimited 这个显式标志，前端不必拿 null 去猜。
    const uploaded = await uploadDraftFile(multipart({ title: "任意大小", category: "record", classification: "internal" }, { name: "a.pdf", type: "application/pdf", bytes: pdfOf(64 * 1024) }, cookie));
    expect(uploaded.status).toBe(201);
  });
});

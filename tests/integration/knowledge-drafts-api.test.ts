// Requirements: PR-004, MR-006, SR-002, AC-012（E-164：草稿区 HTTP 契约与人工确认入库）
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as listDrafts, POST as createDraft } from "@/app/api/v1/knowledge/drafts/route";
import { POST as uploadDraftFile } from "@/app/api/v1/knowledge/drafts/files/route";
import { DELETE as discardDraft, GET as describeDraft } from "@/app/api/v1/knowledge/drafts/[id]/route";
import { POST as promoteDraft } from "@/app/api/v1/knowledge/drafts/[id]/promote/route";
import { GET as draftContent } from "@/app/api/v1/knowledge/drafts/[id]/content/route";
import { GET as listLibrary } from "@/app/api/v1/knowledge/documents/route";
import { GET as downloadVersion } from "@/app/api/v1/knowledge/documents/[id]/versions/[version]/content/route";
import { POST as switchIdentity } from "@/app/api/v1/auth/development-identities/switch/route";

const secret = "0123456789abcdef0123456789abcdef";
const pdf = () => new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x44, 0x72, 0x61, 0x66, 0x74]);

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
  const headers: Record<string, string> = { "x-trace-id": "knowledge-drafts-api-test" };
  if (cookie) headers.cookie = `nexus_session=${encodeURIComponent(cookie)}`;
  return headers;
}

function jsonRequest(url: string, body: unknown, cookie?: string, method = "POST") {
  return new Request(url, {
    method, headers: { ...cookieHeaders(cookie), "content-type": "application/json" }, body: JSON.stringify(body),
  });
}

function getRequest(url: string, cookie?: string) {
  return new Request(url, { headers: cookieHeaders(cookie) });
}

function multipart(fields: Record<string, string>, file: { name: string; type: string; bytes: Uint8Array } | undefined, cookie?: string) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  if (file) form.set("file", new File([file.bytes as unknown as BlobPart], file.name, { type: file.type }));
  return new Request("http://localhost/api/v1/knowledge/drafts/files", { method: "POST", headers: cookieHeaders(cookie), body: form });
}

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

async function setup() {
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SESSION_SECRET", secret);
  vi.stubEnv("DATABASE_URL", "");
  // 契约测试不落盘：用内存实现验证链路与状态码。
  vi.stubEnv("NEXUS_FILE_STORAGE_PROVIDER", "memory");
  return identityCookie("manager");
}

async function newDraft(cookie: string, overrides: Record<string, unknown> = {}) {
  const response = await createDraft(jsonRequest("http://localhost/api/v1/knowledge/drafts", {
    title: "差旅报销管理办法（草稿）", content: "第一条 目的。为规范差旅报销……",
    category: "policy", classification: "internal", summary: "差旅报销口径。", ...overrides,
  }, cookie));
  expect(response.status).toBe(201);
  return (await response.json()).data.draft as { id: string; expiresAt: string; status: string };
}

describe("草稿区 HTTP 契约（E-164）", () => {
  it("建文本草稿 → 列表（不给整篇正文）→ 详情（给正文）→ 企业库里没有它", async () => {
    const cookie = await setup();
    const draft = await newDraft(cookie);

    const listed = await (await listDrafts(getRequest("http://localhost/api/v1/knowledge/drafts", cookie))).json();
    const entry = listed.data.drafts.find((item: { id: string }) => item.id === draft.id);
    expect(entry).toMatchObject({ kind: "text", status: "draft", classification: "internal", category: "policy" });
    expect(entry.contentLength).toBeGreaterThan(10);
    expect(entry.content).toBeUndefined();
    expect(entry.contentPreview).toContain("第一条 目的。");

    const detail = await (await describeDraft(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, cookie), { params: Promise.resolve({ id: draft.id }) })).json();
    expect(detail.data.text).toContain("差旅报销");
    expect(detail.data.draft.content).toBeUndefined();
    expect(detail.data.notice).toContain("草稿");

    // 草稿不是条目：企业信息库里没有它。
    const library = await (await listLibrary(getRequest("http://localhost/api/v1/knowledge/documents", cookie))).json();
    expect(library.data.documents.map((item: { id: string }) => item.id)).not.toContain(draft.id);
  });

  it("没有确认就不入库：409 DRAFT_CONFIRMATION_REQUIRED，且企业库仍然没有它", async () => {
    const cookie = await setup();
    const draft = await newDraft(cookie, { title: "培训管理办法（未确认）" });

    const refused = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/promote`, { confirmed: false }, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("DRAFT_CONFIRMATION_REQUIRED");

    const stillDraft = await (await describeDraft(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, cookie), { params: Promise.resolve({ id: draft.id }) })).json();
    expect(stillDraft.data.draft).toMatchObject({ status: "draft" });
    const library = await (await listLibrary(getRequest("http://localhost/api/v1/knowledge/documents", cookie))).json();
    expect(library.data.documents.some((item: { title: string }) => item.title === "培训管理办法（未确认）")).toBe(false);
  });

  it("确认后入库：条目出现在企业库、草稿置为 promoted，再入库一次 409", async () => {
    const cookie = await setup();
    const draft = await newDraft(cookie, { title: "数据分级管理办法", summary: "分级与适用范围。" });

    const promoted = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/promote`, {
      confirmed: true, confirmationRef: "web:library-draft-tab",
    }, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(promoted.status).toBe(200);
    const data = (await promoted.json()).data;
    expect(data).toMatchObject({ kind: "text", version: 1 });

    const library = await (await listLibrary(getRequest("http://localhost/api/v1/knowledge/documents?keyword=数据分级", cookie))).json();
    expect(library.data.documents.map((item: { id: string }) => item.id)).toContain(data.documentId);

    const after = await (await describeDraft(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, cookie), { params: Promise.resolve({ id: draft.id }) })).json();
    expect(after.data.draft).toMatchObject({ status: "promoted", promotedDocumentId: data.documentId });

    // 界面上的「待确认草稿」页签靠这个过滤：入库后的草稿**不能**再出现在待确认列表里
    // （否则已入库的东西看起来还在等人确认，角标数字也会变成"一共写过几份草稿"）。
    const pendingList = await (await listDrafts(getRequest("http://localhost/api/v1/knowledge/drafts?status=draft", cookie))).json();
    expect(pendingList.data.drafts.map((item: { id: string }) => item.id)).not.toContain(draft.id);
    const promotedList = await (await listDrafts(getRequest("http://localhost/api/v1/knowledge/drafts?status=promoted", cookie))).json();
    expect(promotedList.data.drafts.map((item: { id: string }) => item.id)).toContain(draft.id);

    const again = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/promote`, { confirmed: true }, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(again.status).toBe(409);
  });

  it("文件草稿：上传 → 下载字节一致 → 确认后成为可按版本下载的正式条目", async () => {
    const cookie = await setup();
    const uploaded = await uploadDraftFile(multipart({
      title: "实习生协议（草稿）", category: "agreement", classification: "internal", summary: "三方实习协议。",
    }, { name: "intern-draft.pdf", type: "application/pdf", bytes: pdf() }, cookie));
    expect(uploaded.status).toBe(201);
    const draft = (await uploaded.json()).data.draft;
    expect(draft).toMatchObject({ kind: "file", status: "draft", fileName: "intern-draft.pdf", mediaType: "application/pdf", sizeBytes: pdf().byteLength });

    const content = await draftContent(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/content`, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(content.status).toBe(200);
    expect(content.headers.get("content-type")).toBe("application/pdf");
    expect(content.headers.get("x-content-digest")).toBe(draft.contentDigest);
    expect(content.headers.get("content-disposition")).toContain("intern-draft.pdf");
    expect(Array.from(new Uint8Array(await content.arrayBuffer()))).toEqual(Array.from(pdf()));

    const promoted = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/promote`, { confirmed: true }, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(promoted.status).toBe(200);
    const documentId = (await promoted.json()).data.documentId;

    const downloaded = await downloadVersion(getRequest(`http://localhost/api/v1/knowledge/documents/${documentId}/versions/1/content`, cookie), { params: Promise.resolve({ id: documentId, version: "1" }) });
    expect(downloaded.status).toBe(200);
    expect(Array.from(new Uint8Array(await downloaded.arrayBuffer()))).toEqual(Array.from(pdf()));
    expect(downloaded.headers.get("x-content-digest")).toBe(draft.contentDigest);
  });

  it("别人的草稿：读不到、入库被拒、列表里不出现——一律 404，不确认“有这份草稿”", async () => {
    const cookie = await setup();
    const draft = await newDraft(cookie, { title: "只属于管理员的草稿" });
    const delivery = await identityCookie("delivery");

    // 越权与不存在**同响应**：草稿是私有草稿纸，连"这个 id 存在"都不该告诉别人。
    const read = await describeDraft(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, delivery), { params: Promise.resolve({ id: draft.id }) });
    expect(read.status).toBe(404);
    expect((await read.json()).error.code).toBe("DRAFT_NOT_FOUND");

    const promote = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}/promote`, { confirmed: true }, delivery), { params: Promise.resolve({ id: draft.id }) });
    expect(promote.status).toBe(404);
    const missing = await promoteDraft(jsonRequest(`http://localhost/api/v1/knowledge/drafts/11111111-1111-4111-8111-111111111111/promote`, { confirmed: true }, delivery), { params: Promise.resolve({ id: "11111111-1111-4111-8111-111111111111" }) });
    expect(missing.status).toBe(promote.status);

    const discard = await discardDraft(new Request(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, { method: "DELETE", headers: cookieHeaders(delivery) }), { params: Promise.resolve({ id: draft.id }) });
    expect(discard.status).toBe(404);

    const listed = await (await listDrafts(getRequest("http://localhost/api/v1/knowledge/drafts", delivery))).json();
    expect(listed.data.drafts.map((item: { id: string }) => item.id)).not.toContain(draft.id);
  });

  it("丢弃草稿后再丢弃 409，且读不到内容", async () => {
    const cookie = await setup();
    const draft = await newDraft(cookie, { title: "不要的通知草稿" });

    const discarded = await discardDraft(new Request(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, { method: "DELETE", headers: cookieHeaders(cookie) }), { params: Promise.resolve({ id: draft.id }) });
    expect(discarded.status).toBe(200);
    expect((await discarded.json()).data.draft.status).toBe("discarded");

    const again = await discardDraft(new Request(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, { method: "DELETE", headers: cookieHeaders(cookie) }), { params: Promise.resolve({ id: draft.id }) });
    expect(again.status).toBe(409);
    // 已丢弃的草稿：生成者本人也读不到了（作废就是作废，不留"还能翻出来"的口子）；
    // 对本人来说是"它不在了"，所以是 404 而不是 403。
    const read = await describeDraft(getRequest(`http://localhost/api/v1/knowledge/drafts/${draft.id}`, cookie), { params: Promise.resolve({ id: draft.id }) });
    expect(read.status).toBe(404);
    expect((await read.json()).error.code).toBe("DRAFT_NOT_AVAILABLE");
  });

  it("约束：空标题/空正文 422、TTL 越界 422、文件草稿走错入口 422、缺文件 422", async () => {
    const cookie = await setup();
    const blankTitle = await createDraft(jsonRequest("http://localhost/api/v1/knowledge/drafts", { title: " ", content: "正文。" }, cookie));
    expect(blankTitle.status).toBe(422);
    const blankContent = await createDraft(jsonRequest("http://localhost/api/v1/knowledge/drafts", { title: "没有正文", content: "" }, cookie));
    expect(blankContent.status).toBe(422);
    // 存活期越界（想要"永久草稿"或"秒过期"都会被拒）。
    const tooLong = await createDraft(jsonRequest("http://localhost/api/v1/knowledge/drafts", { title: "永久草稿", content: "正文。", ttlMs: 365 * 24 * 60 * 60 * 1000 }, cookie));
    expect(tooLong.status).toBe(422);

    const notMultipart = await createDraft(jsonRequest("http://localhost/api/v1/knowledge/drafts/files", { title: "走错入口" }, cookie));
    expect([404, 405, 422]).toContain(notMultipart.status);
    const missingFile = await uploadDraftFile(multipart({ title: "没有文件", category: "record", classification: "internal" }, undefined, cookie));
    expect(missingFile.status).toBe(422);
  });

  it("建文件草稿时可以先不写密级以外的元数据，但 TTL 只在允许区间内生效", async () => {
    const cookie = await setup();
    const uploaded = await uploadDraftFile(multipart({
      title: "一小时草稿", category: "record", classification: "internal", ttlMs: String(60 * 60 * 1000),
    }, { name: "short.pdf", type: "application/pdf", bytes: pdf() }, cookie));
    expect(uploaded.status).toBe(201);
    const draft = (await uploaded.json()).data.draft;
    expect(Date.parse(draft.expiresAt) - Date.parse(draft.createdAt)).toBe(60 * 60 * 1000);

    const tooLong = await uploadDraftFile(multipart({
      title: "太久草稿", category: "record", classification: "internal", ttlMs: String(90 * 24 * 60 * 60 * 1000),
    }, { name: "long.pdf", type: "application/pdf", bytes: pdf() }, cookie));
    expect(tooLong.status).toBe(422);
  });
});

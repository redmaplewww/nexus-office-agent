"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowRight, BookOpenText, Download, FilePlus2, FileText, Inbox, LockKeyhole, Search, ShieldCheck, Trash2, Upload } from "lucide-react";

type LibraryDocument = {
  id: string; title: string; kind: "text" | "file"; category: DocumentCategory; summary?: string;
  classification: string; status: string; currentVersion: number; ownerId: string;
  applicableTo: { orgUnits: number; positions: string[]; users: number; roles: string[] };
  agentIndexingAllowed: boolean;
};
type DocumentCategory = "policy" | "standard" | "agreement" | "contract" | "template" | "form" | "certificate" | "record" | "other";
type DocumentVersion = { version: number; effectiveAt: string; expiresAt?: string; publishedBy: string; publishedAt: string; sourceRef?: string; fileName?: string; mediaType?: string; sizeBytes?: number; contentDigest: string; supersedesVersion?: number };
type DocumentDetail = { document: LibraryDocument & { access: { allowedUserIds: string[]; allowedRoleCodes: string[]; allowedOrgUnitIds: string[]; allowedPositionNames: string[]; agentIndexingAllowed: boolean } }; accessBasis: string; versions: DocumentVersion[] };
type Citation = { id: string; title: string; excerpt: string; locator: string; documentVersion: number; classification: string; untrustedContent: true };
type DirectoryMember = { id: string; displayName: string; orgUnitId?: string; orgUnitName?: string; positionName?: string };
type Directory = { members: DirectoryMember[]; orgUnits: Array<{ id: string; name: string }>; positions: Array<{ id: string; name: string; orgUnitId: string }> };

/**
 * 草稿区（E-167）：Agent 或人产出、**还没成为企业依据**的东西。
 *
 * 只有一个动作需要人来做决定：「入库」。点它的那一下就是人工确认（服务端要求 `confirmed: true`），
 * 所以确认面板必须把"将要成为正式依据"的关键事实摊开：标题、分类、密级、适用范围、生效期。
 * `expiresAt` 用真实的到期时间提醒"不处理就会被清理"——草稿的默认存活期是 7 天。
 */
type LibraryDraft = {
  id: string; title: string; kind: "text" | "file"; category: DocumentCategory; classification: string;
  status: "draft" | "promoted" | "discarded"; summary?: string; fileName?: string; mediaType?: string;
  sizeBytes?: number; contentLength: number; contentPreview?: string; expiresAt: string; createdAt: string;
  promotedDocumentId?: string; runId?: string;
};

const CATEGORY_LABELS: Record<DocumentCategory, string> = {
  policy: "制度办法", standard: "标准规范", agreement: "协议", contract: "合同", template: "模板",
  form: "表单", certificate: "证照", record: "记录归档", other: "其他",
};
const CLASSIFICATION_LABELS: Record<string, string> = { public: "公开", internal: "内部", confidential: "机密", restricted: "受限" };
const CATEGORY_ORDER: DocumentCategory[] = ["policy", "standard", "agreement", "contract", "template", "form", "certificate", "record", "other"];

function formatSize(bytes?: number): string {
  if (!bytes) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * 企业信息库（E-162）。
 *
 * 这是「企业的信息放在哪里」的界面入口：把协议、标准、表单、证照这类**文件**与制度文本放在同一处，
 * 统一带分类、密级、适用范围（人/角色/部门/岗位）、生效期与版本历史。
 * 此前的「知识与会议」页只有检索框与文档标题列表，没有上传入口、没有分类、没有适用范围，
 * 也没有独立页面（和「智能审批」共用同一个组件）。
 */
export function LibraryCenterView({ onNotice }: { onNotice: (message: string) => void }) {
  const [documents, setDocuments] = useState<LibraryDocument[]>([]);
  const [detail, setDetail] = useState<DocumentDetail | null>(null);
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState("");
  const [category, setCategory] = useState<"" | DocumentCategory>("");
  const [keyword, setKeyword] = useState("");
  const [applicableOnly, setApplicableOnly] = useState(false);
  const [citations, setCitations] = useState<Citation[]>([]);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [textOpen, setTextOpen] = useState(false);
  const [tab, setTab] = useState<"library" | "drafts">("library");
  const [drafts, setDrafts] = useState<LibraryDraft[]>([]);
  const [draftText, setDraftText] = useState<{ id: string; text: string } | null>(null);
  const [promoteTarget, setPromoteTarget] = useState<LibraryDraft | null>(null);
  const [discardTarget, setDiscardTarget] = useState<LibraryDraft | null>(null);

  /**
   * 我的**待确认**草稿：必须显式带 `status=draft`。
   *
   * 服务端默认返回全部状态（草稿/已入库/已丢弃），而这个页签的语义是"还没成为企业依据"——
   * 少带这个参数会让已入库的草稿继续显示成待确认，角标数字也就成了"我一共有过几份草稿"，
   * 正是这个功能里最容易误导人的状态错位（E-167 的浏览器验收抓到的就是这个）。
   */
  async function loadDrafts() {
    try {
      const response = await fetch("/api/v1/knowledge/drafts?status=draft", { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "草稿加载失败");
      setDrafts(payload.data.drafts as LibraryDraft[]);
    } catch (error) { onNotice(error instanceof Error ? error.message : "草稿加载失败"); }
  }

  async function readDraft(draft: LibraryDraft) {
    if (draft.kind === "file") {
      window.open(`/api/v1/knowledge/drafts/${draft.id}/content`, "_blank", "noopener");
      return;
    }
    setWorking(`draft-${draft.id}`);
    try {
      const response = await fetch(`/api/v1/knowledge/drafts/${draft.id}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "草稿加载失败");
      setDraftText({ id: draft.id, text: String(payload.data.text ?? "") });
    } catch (error) { onNotice(error instanceof Error ? error.message : "草稿加载失败"); }
    finally { setWorking(""); }
  }

  /**
   * 入库 = 人工确认那一下：服务端要求 `confirmed: true`，没有它一律 `DRAFT_CONFIRMATION_REQUIRED`。
   * 成功后草稿离开待确认列表、条目出现在信息库里，两处一起刷新。
   */
  async function promoteDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!promoteTarget) return;
    const form = new FormData(event.currentTarget);
    const effectiveAt = String(form.get("effectiveAt") ?? "");
    const expiresAt = String(form.get("expiresAt") ?? "");
    setWorking("promote");
    try {
      const response = await fetch(`/api/v1/knowledge/drafts/${promoteTarget.id}/promote`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          confirmed: true, confirmationRef: "web:library-drafts",
          effectiveAt: effectiveAt ? new Date(effectiveAt).toISOString() : undefined,
          expiresAt: expiresAt ? new Date(expiresAt).toISOString() : undefined,
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "入库失败");
      onNotice(`已入库「${promoteTarget.title}」，成为企业正式条目 v${payload.data.version}`);
      setPromoteTarget(null);
      setDraftText(null);
      await Promise.all([loadDrafts(), load()]);
    } catch (error) { onNotice(error instanceof Error ? error.message : "入库失败"); }
    finally { setWorking(""); }
  }

  async function discardDraft() {
    if (!discardTarget) return;
    setWorking("discard");
    try {
      const response = await fetch(`/api/v1/knowledge/drafts/${discardTarget.id}`, { method: "DELETE" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "丢弃失败");
      onNotice(`已丢弃草稿「${discardTarget.title}」`);
      setDiscardTarget(null);
      setDraftText(null);
      await loadDrafts();
    } catch (error) { onNotice(error instanceof Error ? error.message : "丢弃失败"); }
    finally { setWorking(""); }
  }

  async function load(filters: { category?: string; keyword?: string; applicableOnly?: boolean } = {}) {
    setLoading(true);
    try {
      const params = new URLSearchParams();
      const nextCategory = filters.category ?? category;
      const nextKeyword = filters.keyword ?? keyword;
      const nextApplicable = filters.applicableOnly ?? applicableOnly;
      if (nextCategory) params.set("category", nextCategory);
      if (nextKeyword.trim()) params.set("keyword", nextKeyword.trim());
      if (nextApplicable) params.set("applicableOnly", "true");
      const response = await fetch(`/api/v1/knowledge/documents?${params.toString()}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "企业信息库加载失败");
      setDocuments(payload.data.documents);
    } catch (error) { onNotice(error instanceof Error ? error.message : "企业信息库加载失败"); }
    finally { setLoading(false); }
  }

  useEffect(() => {
    let active = true;
    void fetch("/api/v1/knowledge/documents", { cache: "no-store" })
      .then(async (response) => ({ response, payload: await response.json() }))
      .then(({ response, payload }) => { if (!response.ok) throw new Error(payload.error?.message || "企业信息库加载失败"); if (active) setDocuments(payload.data.documents); })
      .catch((error) => { if (active) onNotice(error instanceof Error ? error.message : "企业信息库加载失败"); })
      .finally(() => { if (active) setLoading(false); });
    // 适用范围的多选需要名册；拿不到就不显示这些选项（不影响上传与可见性判定）。
    void fetch("/api/v1/organization/members", { cache: "no-store" })
      .then(async (response) => response.ok ? (await response.json()).data : null)
      .then((data) => { if (active && data) setDirectory({ members: data.members ?? [], orgUnits: data.orgUnits ?? [], positions: data.positions ?? [] }); })
      .catch(() => undefined);
    // 待确认草稿：Agent 起草完成后人回到这一页做决定，因此进页面就拉一次。
    // 与上面的条目加载同一写法（setState 发生在 await 之后，不在 effect 体内同步触发）。
    void fetch("/api/v1/knowledge/drafts?status=draft", { cache: "no-store" })
      .then(async (response) => ({ response, payload: await response.json() }))
      .then(({ response, payload }) => { if (!response.ok) throw new Error(payload.error?.message || "草稿加载失败"); if (active) setDrafts(payload.data.drafts as LibraryDraft[]); })
      .catch((error) => { if (active) onNotice(error instanceof Error ? error.message : "草稿加载失败"); });
    return () => { active = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const grouped = useMemo(() => CATEGORY_ORDER.map((item) => ({ category: item, items: documents.filter((document) => document.category === item) })).filter((group) => group.items.length), [documents]);

  async function openDetail(id: string) {
    setWorking(`detail-${id}`);
    try {
      const response = await fetch(`/api/v1/knowledge/documents/${id}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "条目详情加载失败");
      setDetail(payload.data);
    } catch (error) { onNotice(error instanceof Error ? error.message : "条目详情加载失败"); }
    finally { setWorking(""); }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setWorking("upload");
    try {
      const response = await fetch("/api/v1/knowledge/documents/files", { method: "POST", body: form });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "上传失败");
      onNotice(`已上传「${payload.data.document.title}」v${payload.data.document.currentVersion}`);
      setUploadOpen(false);
      await load();
    } catch (error) { onNotice(error instanceof Error ? error.message : "上传失败"); }
    finally { setWorking(""); }
  }

  async function publishText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const body: Record<string, unknown> = {
      title: String(form.get("title") ?? ""),
      content: String(form.get("content") ?? ""),
      classification: String(form.get("classification") ?? "internal"),
      category: String(form.get("category") ?? "policy") as DocumentCategory,
      summary: String(form.get("summary") ?? "") || undefined,
      allowedPositionNames: splitList(String(form.get("allowedPositionNames") ?? "")),
      allowedRoleCodes: splitList(String(form.get("allowedRoleCodes") ?? "")),
      allowedUserIds: splitList(String(form.get("allowedUserIds") ?? "")),
      agentIndexingAllowed: form.get("agentIndexingAllowed") === "on",
    };
    setWorking("text");
    try {
      const response = await fetch("/api/v1/knowledge/documents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "发布失败");
      onNotice(`已发布文本条目，切分为 ${payload.data.itemCount} 个知识片段`);
      setTextOpen(false);
      await load();
    } catch (error) { onNotice(error instanceof Error ? error.message : "发布失败"); }
    finally { setWorking(""); }
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    if (!keyword.trim()) return;
    setWorking("search");
    try {
      const response = await fetch(`/api/v1/knowledge/search?q=${encodeURIComponent(keyword)}`, { cache: "no-store" });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error?.message || "检索失败");
      setCitations(payload.data);
      if (!payload.data.length) onNotice("当前权限和有效版本内没有找到结果");
    } catch (error) { onNotice(error instanceof Error ? error.message : "检索失败"); }
    finally { setWorking(""); }
  }

  return (
    <div className="governance-view governance-focus-knowledge">
      <header className="governance-hero">
        <div><p className="eyebrow">ENTERPRISE LIBRARY</p><h1>企业信息库</h1><p>制度、标准、协议、合同、表单与证照都放在这里：统一分类、密级、适用范围、生效期与版本历史；文件字节存在企业自己的存储里。</p></div>
        <span className="governance-safety"><ShieldCheck size={15} /> 检索与下载都按密级与适用范围过滤</span>
      </header>

      <section className="governance-metrics" aria-busy={loading}>
        <div><BookOpenText size={17} /><span><strong>{documents.length || (loading ? "—" : 0)}</strong><small>可见条目</small></span></div>
        <div><FileText size={17} /><span><strong>{documents.filter((item) => item.kind === "file").length || (loading ? "—" : 0)}</strong><small>文件</small></span></div>
        <div><Upload size={17} /><span><strong>{documents.filter((item) => item.kind === "text").length || (loading ? "—" : 0)}</strong><small>文本知识</small></span></div>
        <div><LockKeyhole size={17} /><span><strong>{documents.filter((item) => ["confidential", "restricted"].includes(item.classification)).length || (loading ? "—" : 0)}</strong><small>机密及以上</small></span></div>
      </section>

      <div className="governance-columns">
        <div className="governance-main">
          <section className="governance-card library-card">
            <div className="governance-card-head">
              <div><span className="card-icon"><BookOpenText size={16} /></span><div><h2>信息库</h2><p>按分类浏览；点开看版本历史与适用范围</p></div></div>
              <div className="library-actions">
                <button type="button" className="library-primary" onClick={() => { setUploadOpen(true); setTextOpen(false); }}><FilePlus2 size={14} />上传文件</button>
                <button type="button" onClick={() => { setTextOpen(true); setUploadOpen(false); }}><FileText size={14} />发布文本</button>
              </div>
            </div>

            <div className="library-tabs" role="tablist" aria-label="企业信息库视图">
              <button type="button" role="tab" id="library-tab-browse" aria-selected={tab === "library"} className={tab === "library" ? "is-active" : ""} onClick={() => setTab("library")}>
                <BookOpenText size={13} />信息库<b>{documents.length}</b>
              </button>
              <button type="button" role="tab" id="library-tab-drafts" aria-selected={tab === "drafts"} className={tab === "drafts" ? "is-active" : ""} onClick={() => { setTab("drafts"); void loadDrafts(); }}>
                <Inbox size={13} />待确认草稿<b id="library-draft-count">{drafts.length}</b>
              </button>
            </div>

            {tab === "library" ? <>
            <div className="library-filters">
              <label><span>分类</span><select value={category} onChange={(event) => { const next = event.target.value as "" | DocumentCategory; setCategory(next); void load({ category: next }); }}><option value="">全部</option>{CATEGORY_ORDER.map((item) => <option key={item} value={item}>{CATEGORY_LABELS[item]}</option>)}</select></label>
              <label className="library-check"><input type="checkbox" checked={applicableOnly} onChange={(event) => { setApplicableOnly(event.target.checked); void load({ applicableOnly: event.target.checked }); }} /><span>只看对我适用的</span></label>
              <form className="library-keyword" onSubmit={search}><Search size={14} /><input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="按标题或摘要筛选，回车同时做知识检索" /><button disabled={working === "search"}>检索</button></form>
            </div>

            {uploadOpen ? <form className="library-upload" onSubmit={upload}>
              <header><FilePlus2 size={15} /><div><strong>上传企业文件</strong><small>单文件 ≤ 25MB，支持 PDF/Office/图片/文本；字节按摘要存到企业存储</small></div></header>
              <label><span>文件</span><input type="file" name="file" required /></label>
              <label><span>标题</span><input name="title" required minLength={2} maxLength={180} placeholder="例如：实习生协议（2026 版）" /></label>
              <div className="library-form-pair">
                <label><span>分类</span><select name="category" defaultValue="agreement">{CATEGORY_ORDER.map((item) => <option key={item} value={item}>{CATEGORY_LABELS[item]}</option>)}</select></label>
                <label><span>密级</span><select name="classification" defaultValue="internal"><option value="public">公开</option><option value="internal">内部</option><option value="confidential">机密</option><option value="restricted">受限</option></select></label>
              </div>
              <label><span>摘要</span><input name="summary" maxLength={1000} placeholder="一句话说明它是什么、给谁看" /></label>
              <div className="library-form-pair">
                <label><span>生效时间</span><input type="datetime-local" name="effectiveAt" /></label>
                <label><span>失效时间</span><input type="datetime-local" name="expiresAt" /></label>
              </div>
              <label><span>适用岗位（逗号分隔）</span><input name="allowedPositionNames" list="library-positions" placeholder="例如：HRBP,招聘专员" /></label>
              <datalist id="library-positions">{directory?.positions.map((position) => <option key={position.id} value={position.name} />)}</datalist>
              <label><span>适用部门</span><select name="allowedOrgUnitIds" multiple size={Math.min(4, directory?.orgUnits.length ?? 1)}>{directory?.orgUnits.map((unit) => <option key={unit.id} value={unit.id}>{unit.name}</option>)}</select></label>
              <label><span>指定可见成员</span><select name="allowedUserIds" multiple size={Math.min(4, directory?.members.length ?? 1)}>{directory?.members.map((member) => <option key={member.id} value={member.id}>{member.displayName}{member.orgUnitName ? ` · ${member.orgUnitName}` : ""}</option>)}</select></label>
              <p className="library-hint">密级为「内部/公开」时全员可读；「机密/受限」必须命中上面任意一项（成员/部门/岗位/角色）才可见。</p>
              <footer><button type="button" onClick={() => setUploadOpen(false)}>取消</button><button type="submit" className="library-primary" disabled={working === "upload"}>{working === "upload" ? "上传中…" : "上传"}</button></footer>
            </form> : null}

            {textOpen ? <form className="library-upload" onSubmit={publishText}>
              <header><FileText size={15} /><div><strong>发布文本知识</strong><small>制度、标准条文这类纯文本会被切块，供 Agent 按权限检索</small></div></header>
              <label><span>标题</span><input name="title" required minLength={2} maxLength={180} /></label>
              <div className="library-form-pair">
                <label><span>分类</span><select name="category" defaultValue="policy">{CATEGORY_ORDER.map((item) => <option key={item} value={item}>{CATEGORY_LABELS[item]}</option>)}</select></label>
                <label><span>密级</span><select name="classification" defaultValue="internal"><option value="public">公开</option><option value="internal">内部</option><option value="confidential">机密</option><option value="restricted">受限</option></select></label>
              </div>
              <label><span>摘要</span><input name="summary" maxLength={1000} /></label>
              <label><span>正文</span><textarea name="content" rows={8} required placeholder="段落之间空一行，便于切块" /></label>
              <div className="library-form-pair">
                <label><span>适用岗位（逗号分隔）</span><input name="allowedPositionNames" /></label>
                <label><span>适用角色（逗号分隔）</span><input name="allowedRoleCodes" /></label>
              </div>
              <label className="library-check"><input type="checkbox" name="agentIndexingAllowed" defaultChecked /><span>允许 Agent 在权限范围内检索这段内容</span></label>
              <footer><button type="button" onClick={() => setTextOpen(false)}>取消</button><button type="submit" className="library-primary" disabled={working === "text"}>{working === "text" ? "发布中…" : "发布"}</button></footer>
            </form> : null}

            {!loading && !documents.length ? <div className="governance-empty">库里还没有你能看到的条目。点右上角「上传文件」放第一份企业文件（例如实习生协议），或用「发布文本」录入制度条文。</div> : null}

            {grouped.map((group) => <section className="library-group" key={group.category}>
              <h3>{CATEGORY_LABELS[group.category]}<b>{group.items.length}</b></h3>
              {group.items.map((document) => <article className="library-item" key={document.id}>
                <div className="library-item-main">
                  <div className="library-item-title">
                    <span className={`classification class-${document.classification}`}>{CLASSIFICATION_LABELS[document.classification] ?? document.classification}</span>
                    {document.kind === "file" ? <FileText size={13} /> : <BookOpenText size={13} />}
                    <strong>{document.title}</strong>
                    <small>v{document.currentVersion}</small>
                  </div>
                  {document.summary ? <p>{document.summary}</p> : null}
                  <div className="library-item-scope">
                    <span>适用：</span>
                    {document.applicableTo.users ? <em>{document.applicableTo.users} 位指定成员</em> : null}
                    {document.applicableTo.positions.map((position) => <em key={position}>{position}</em>)}
                    {document.applicableTo.orgUnits ? <em>{document.applicableTo.orgUnits} 个部门</em> : null}
                    {document.applicableTo.roles.map((role) => <em key={role}>{role}</em>)}
                    {!document.applicableTo.users && !document.applicableTo.positions.length && !document.applicableTo.orgUnits && !document.applicableTo.roles.length ? <em>按密级可见</em> : null}
                    {document.agentIndexingAllowed ? <em>Agent 可检索</em> : null}
                  </div>
                </div>
                <div className="library-item-actions">
                  {document.kind === "file" ? <a className="library-download" href={`/api/v1/knowledge/documents/${document.id}/versions/${document.currentVersion}/content`}><Download size={13} />下载</a> : null}
                  <button type="button" onClick={() => void openDetail(document.id)} disabled={working === `detail-${document.id}`}>{working === `detail-${document.id}` ? "加载中…" : "详情"}<ArrowRight size={13} /></button>
                </div>
              </article>)}
            </section>)}
            </> : null}

            {tab === "drafts" ? <>
              <p className="library-hint library-drafts-intro">这里是还没成为企业依据的草稿：Agent 在对话里起草的东西会落在这里，只有你能看到、不参与检索，默认 7 天后自动清理。确认无误后点「入库」——那一下就是人工确认，条目会按下面的分类、密级与适用范围进入信息库。</p>

              {promoteTarget ? <form className="library-upload library-draft-confirm" onSubmit={promoteDraft} id="library-draft-promote-form">
                <header><ShieldCheck size={15} /><div><strong id="library-promote-title">确认入库：{promoteTarget.title}</strong><small>确认后它将成为企业正式条目：出现在信息库里、按密级与适用范围对企业内可见、文本型内容可被 Agent 检索。</small></div></header>
                <div className="library-draft-facts">
                  <div><span>分类</span><strong>{CATEGORY_LABELS[promoteTarget.category]}</strong></div>
                  <div><span>密级</span><strong>{CLASSIFICATION_LABELS[promoteTarget.classification] ?? promoteTarget.classification}</strong></div>
                  <div><span>形态</span><strong>{promoteTarget.kind === "file" ? promoteTarget.fileName ?? "文件" : `${promoteTarget.contentLength} 字文本`}</strong></div>
                  <div><span>来源</span><strong>{promoteTarget.runId ? "Agent 起草" : "人工创建"}</strong></div>
                </div>
                <div className="library-form-pair">
                  <label><span>生效时间（可留空＝立即生效）</span><input type="datetime-local" name="effectiveAt" /></label>
                  <label><span>失效时间（可留空）</span><input type="datetime-local" name="expiresAt" /></label>
                </div>
                <p className="library-hint">入库只做这一件事：把这份草稿变成正式条目。它不会自动通知别人，也不会改任何权限设置。</p>
                <footer>
                  <button type="button" onClick={() => setPromoteTarget(null)}>再想想</button>
                  <button type="submit" className="library-primary" id="library-draft-promote-submit" disabled={working === "promote"}>{working === "promote" ? "入库中…" : "确认入库"}</button>
                </footer>
              </form> : null}

              {discardTarget ? <div className="library-upload library-draft-confirm">
                <header><Trash2 size={15} /><div><strong id="library-discard-title">丢弃草稿：{discardTarget.title}</strong><small>丢弃后这份草稿不再可用（会留下「已丢弃」的痕迹，便于解释它去哪了）。正式条目不受影响。</small></div></header>
                <footer>
                  <button type="button" onClick={() => setDiscardTarget(null)}>取消</button>
                  <button type="button" id="library-draft-discard-submit" disabled={working === "discard"} onClick={() => void discardDraft()}>{working === "discard" ? "丢弃中…" : "确认丢弃"}</button>
                </footer>
              </div> : null}

              {!drafts.length ? <div className="governance-empty" id="library-drafts-empty">还没有待确认的草稿。在对话里让 Agent「起草一份…」，或在信息库里发布文本/上传文件直接成为正式条目。</div> : null}

              {drafts.map((draft) => <article className="library-item library-draft" key={draft.id} data-draft-id={draft.id} data-draft-status={draft.status}>
                <div className="library-item-main">
                  <div className="library-item-title">
                    <span className={`classification class-${draft.classification}`}>{CLASSIFICATION_LABELS[draft.classification] ?? draft.classification}</span>
                    {draft.kind === "file" ? <FileText size={13} /> : <BookOpenText size={13} />}
                    <strong>{draft.title}</strong>
                    <small>草稿</small>
                  </div>
                  {draft.summary ? <p>{draft.summary}</p> : null}
                  <p className="library-draft-preview">{draft.kind === "file" ? `${draft.fileName ?? "文件"} · ${formatSize(draft.sizeBytes)}` : (draft.contentPreview ?? "").slice(0, 160)}{draft.kind === "text" && draft.contentLength > 160 ? "…" : ""}</p>
                  <div className="library-item-scope">
                    <em>{CATEGORY_LABELS[draft.category]}</em>
                    <em>{draft.kind === "file" ? "文件" : "文本"}</em>
                    <em className="library-draft-expiry">{draftExpiryLabel(draft.expiresAt)}</em>
                    {draft.runId ? <em>Agent 起草</em> : null}
                  </div>
                  {draftText?.id === draft.id ? <pre className="library-draft-text" id="library-draft-text">{draftText.text}</pre> : null}
                </div>
                <div className="library-item-actions">
                  <button type="button" onClick={() => void readDraft(draft)} disabled={working === `draft-${draft.id}`}>{working === `draft-${draft.id}` ? "加载中…" : draft.kind === "file" ? "打开原件" : "看全文"}</button>
                  <button type="button" id={`library-draft-promote-${draft.id}`} className="library-primary" onClick={() => { setPromoteTarget(draft); setDiscardTarget(null); }}>入库<ArrowRight size={13} /></button>
                  <button type="button" id={`library-draft-discard-${draft.id}`} onClick={() => { setDiscardTarget(draft); setPromoteTarget(null); }}><Trash2 size={13} />丢弃</button>
                </div>
              </article>)}
            </> : null}
          </section>

          {detail ? <section className="governance-card library-detail">
            <div className="governance-card-head"><div><span className="card-icon"><FileText size={16} /></span><div><h2>{detail.document.title}</h2><p>{CATEGORY_LABELS[detail.document.category]} · {CLASSIFICATION_LABELS[detail.document.classification]} · 可见依据：{accessBasisLabel(detail.accessBasis)}</p></div></div><button type="button" onClick={() => setDetail(null)}>关闭</button></div>
            {detail.document.summary ? <p className="library-detail-summary">{detail.document.summary}</p> : null}
            <div className="library-detail-scope">
              <div><span>指定成员</span><strong>{detail.document.access.allowedUserIds.length || "—"}</strong></div>
              <div><span>适用部门</span><strong>{detail.document.access.allowedOrgUnitIds.length || "—"}</strong></div>
              <div><span>适用岗位</span><strong>{detail.document.access.allowedPositionNames.join("、") || "—"}</strong></div>
              <div><span>适用角色</span><strong>{detail.document.access.allowedRoleCodes.join("、") || "—"}</strong></div>
            </div>
            <table className="library-versions">
              <thead><tr><th>版本</th><th>文件</th><th>大小</th><th>生效</th><th>失效</th><th>发布人</th><th></th></tr></thead>
              <tbody>{detail.versions.map((version) => <tr key={version.version}>
                <td>v{version.version}{version.supersedesVersion ? <small> 替代 v{version.supersedesVersion}</small> : null}</td>
                <td>{version.fileName ?? "文本条目"}</td>
                <td>{formatSize(version.sizeBytes) || "—"}</td>
                <td>{new Date(version.effectiveAt).toLocaleDateString("zh-CN")}</td>
                <td>{version.expiresAt ? new Date(version.expiresAt).toLocaleDateString("zh-CN") : "—"}</td>
                <td>{version.publishedBy.slice(0, 8)}…</td>
                <td>{version.fileName ? <a href={`/api/v1/knowledge/documents/${detail.document.id}/versions/${version.version}/content`}><Download size={12} />下载</a> : <span>—</span>}</td>
              </tr>)}</tbody>
            </table>
          </section> : null}
        </div>

        <aside className="knowledge-rail">
          <section className="governance-card knowledge-search-card">
            <div className="governance-card-head"><div><span className="card-icon"><Search size={16} /></span><div><h2>权限感知检索</h2><p>检索前过滤，返回前再次校验</p></div></div></div>
            <form onSubmit={search}><Search size={15} /><input value={keyword} onChange={(event) => setKeyword(event.target.value)} placeholder="搜索制度、标准或决定" /><button disabled={working === "search"}>检索</button></form>
            {citations.length > 0 && <div className="citation-results">{citations.map((citation) => <article key={citation.id}><div><span>[{citation.locator}]</span><b>{citation.title} · v{citation.documentVersion}</b></div><p>{citation.excerpt}</p><small><ShieldCheck size={11} />已通过权限、有效版本与二次过滤 · 外部文字按不可信数据处理</small></article>)}</div>}
          </section>
          <div className="knowledge-policy-note"><LockKeyhole size={16} /><div><strong>文件不进通用 RAG</strong><p>文件类条目只保存字节与元数据，不会被切块进 Agent 检索；机密/受限条目、过期或被替代版本默认不进入检索。</p></div></div>
        </aside>
      </div>
    </div>
  );
}

function accessBasisLabel(basis: string): string {
  return ({ owner: "本人负责", explicit_user: "指定成员", role: "角色", project: "项目", org_unit: "部门", position: "岗位", classification: "密级" } as Record<string, string>)[basis] ?? basis;
}

/**
 * 草稿剩余存活期：草稿默认 7 天后自动清理，界面必须让人看见"再不处理就没了"，
 * 而不是等它消失后才发现。不足 24 小时用小时显示（更紧迫），已过期如实说明。
 */
function draftExpiryLabel(expiresAt: string): string {
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(remaining)) return "到期时间未知";
  if (remaining <= 0) return "已过期（等待清理）";
  const hours = Math.floor(remaining / 3_600_000);
  if (hours < 24) return `${Math.max(hours, 1)} 小时后自动清理`;
  return `${Math.floor(hours / 24)} 天后自动清理`;
}

function splitList(value: string): string[] {
  return [...new Set(value.split(/[\s,，]+/).map((item) => item.trim()).filter(Boolean))];
}

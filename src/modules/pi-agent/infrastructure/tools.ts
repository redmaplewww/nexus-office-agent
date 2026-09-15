import { createHash } from "node:crypto";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import type { RequestContext } from "@/src/platform/context/request-context";
import type {
  PiProfileId,
  PiSandbox,
  PiSandboxFile,
} from "@/src/modules/pi-agent/domain/contracts";
import { assertPiToolAllowed } from "@/src/modules/pi-agent/application/policy";
import type { SandboxOrchestrator } from "@/src/modules/pi-agent/application/sandbox-orchestrator";
import type { PiWorkspaceFileGateway } from "@/src/modules/pi-agent/application/workspace-file-gateway";

function text(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], details: {} };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

type Snapshot = { files: PiSandboxFile[]; diff: string; digest: string };
type FileChange = { path: string; operation: "create" | "replace" | "delete"; beforeDigest?: string; afterDigest?: string };

function validateSnapshot(value: Snapshot): Map<string, PiSandboxFile> {
  if (!value || !Array.isArray(value.files) || typeof value.digest !== "string" || typeof value.diff !== "string") {
    throw new Error("PI_SANDBOX_SNAPSHOT_INCOMPLETE");
  }
  const files = new Map<string, PiSandboxFile>();
  let totalBytes = 0;
  for (const file of value.files) {
    if (!file || typeof file.path !== "string" || !file.path || file.path.startsWith("/") || file.path.includes("\\") || /[\x00-]/.test(file.path) || file.path.split("/").some((part) => !part || part === "." || part === "..") || Buffer.byteLength(file.path, "utf8") > 512 || typeof file.content !== "string" || Buffer.byteLength(file.content, "utf8") > 1_500_000 || !/^[a-f0-9]{64}$/.test(file.digest)) {
      throw new Error("PI_SANDBOX_SNAPSHOT_INVALID");
    }
    totalBytes += Buffer.byteLength(file.content, "utf8");
    if (totalBytes > 2_000_000) throw new Error("PI_SANDBOX_SNAPSHOT_TOO_LARGE");
    if (files.has(file.path) || digest(file.content) !== file.digest) throw new Error("PI_SANDBOX_SNAPSHOT_INVALID");
    if (file.version !== undefined && (!Number.isInteger(file.version) || file.version < 1)) throw new Error("PI_SANDBOX_SNAPSHOT_INVALID");
    files.set(file.path, file);
  }
  if (Buffer.byteLength(value.diff, "utf8") > 2_000_000 || digest(JSON.stringify(value.files)) !== value.digest) throw new Error("PI_SANDBOX_SNAPSHOT_INVALID");
  return files;
}

function changes(before: Map<string, PiSandboxFile>, after: Map<string, PiSandboxFile>): FileChange[] {
  const result: FileChange[] = [];
  for (const [path, file] of after) {
    const previous = before.get(path);
    if (!previous) result.push({ path, operation: "create", afterDigest: file.digest });
    else if (previous.digest !== file.digest) result.push({ path, operation: "replace", beforeDigest: previous.digest, afterDigest: file.digest });
  }
  for (const [path, file] of before) {
    if (!after.has(path)) result.push({ path, operation: "delete", beforeDigest: file.digest });
  }
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

export function createPiWorkspaceTools(input: {
  context: RequestContext;
  profile: PiProfileId;
  sandbox: PiSandbox;
  gateway?: PiWorkspaceFileGateway;
  orchestrator?: SandboxOrchestrator;
  /** @deprecated Raw providers are never used; callers must supply the gateway. */
  provider?: unknown;
}) {
  const { context, profile, sandbox, gateway, orchestrator } = input;
  const allowed = (toolName: string) => assertPiToolAllowed(profile, toolName, context);
  const files: PiWorkspaceFileGateway = gateway ?? {
    read: async () => { throw new Error("PI_WORKSPACE_FILE_GATEWAY_UNAVAILABLE"); },
    list: async () => { throw new Error("PI_WORKSPACE_FILE_GATEWAY_UNAVAILABLE"); },
    write: async () => { throw new Error("PI_WORKSPACE_FILE_GATEWAY_UNAVAILABLE"); },
    applyPatch: async () => { throw new Error("PI_WORKSPACE_FILE_GATEWAY_UNAVAILABLE"); },
  };

  return [
    defineTool({
      name: "workspace_read", label: "Workspace read", promptSnippet: "Read a file from the isolated workspace.",
      description: "Read a UTF-8 text file from the current tenant-scoped sandbox. Paths are relative to the workspace.",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 512 }) }),
      async execute(_toolCallId, params) {
        allowed("workspace_read");
        const file = await files.read(params.path);
        return text({ path: file.path, digest: file.digest, version: file.version, content: file.content });
      },
    }),
    defineTool({
      name: "workspace_list", label: "Workspace list", promptSnippet: "List files in the isolated workspace.",
      description: "List direct children under a relative path in the current tenant-scoped sandbox.",
      parameters: Type.Object({ path: Type.Optional(Type.String({ maxLength: 512 })) }),
      async execute(_toolCallId, params) {
        allowed("workspace_list");
        return text(await files.list(params.path ?? ""));
      },
    }),
    defineTool({
      name: "workspace_write", label: "Workspace write", promptSnippet: "Write a file inside the isolated workspace.",
      description: "Write a UTF-8 text file inside the current tenant-scoped sandbox. This never writes to the host filesystem.",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 512 }), content: Type.String({ maxLength: 2_000_000 }), expectedDigest: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })), expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })) }),
      async execute(_toolCallId, params) {
        allowed("workspace_write");
        return text(await files.write(params.path, params.content, { expectedDigest: params.expectedDigest, expectedVersion: params.expectedVersion }));
      },
    }),
    defineTool({
      name: "workspace_apply_patch", label: "Workspace patch", promptSnippet: "Apply an exact-context patch inside the isolated workspace.",
      description: "Replace one exact text fragment in a workspace file. The operation fails if the old context is absent.",
      parameters: Type.Object({ path: Type.String({ minLength: 1, maxLength: 512 }), oldText: Type.String({ minLength: 1, maxLength: 100_000 }), newText: Type.String({ maxLength: 100_000 }), expectedDigest: Type.Optional(Type.String({ minLength: 64, maxLength: 64 })), expectedVersion: Type.Optional(Type.Integer({ minimum: 0 })) }),
      async execute(_toolCallId, params) {
        allowed("workspace_apply_patch");
        return text(await files.applyPatch(params.path, params.oldText, params.newText, { expectedDigest: params.expectedDigest, expectedVersion: params.expectedVersion }));
      },
    }),
    defineTool({
      name: "workspace_run", label: "Sandbox command", promptSnippet: "Run a command in the isolated sandbox.",
      description: "Run a command in the session sandbox. The server policy, not the model, determines whether execution is available.",
      parameters: Type.Object({ command: Type.String({ minLength: 1, maxLength: 8_000 }) }),
      async execute(_toolCallId, params, signal) {
        allowed("workspace_run");
        if (!orchestrator) throw new Error("PI_SANDBOX_ORCHESTRATOR_UNAVAILABLE");
        let before: Map<string, PiSandboxFile>;
        try {
          before = validateSnapshot(await orchestrator.snapshot(context, sandbox));
        } catch {
          return text({ ok: false, output: "命令执行前无法完整核对 Workspace 快照。", errorCode: "PI_SANDBOX_SNAPSHOT_UNKNOWN" });
        }
        const result = await orchestrator.exec(context, sandbox, params.command, signal);
        let after: Map<string, PiSandboxFile>;
        try {
          after = validateSnapshot(await orchestrator.snapshot(context, sandbox));
        } catch {
          return text({ ok: false, output: "命令已返回，但执行后的 Workspace 快照无法完整核对。", errorCode: "PI_SANDBOX_SNAPSHOT_UNKNOWN", result: { ok: result.ok, exitCode: result.exitCode } });
        }
        return text({ ...result, fileChanges: changes(before, after) });
      },
    }),
  ];
}

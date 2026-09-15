import type { RequestContext } from "@/src/platform/context/request-context";
import { assertPiPermission } from "@/src/modules/pi-agent/application/policy";
import type { SandboxOrchestrator } from "@/src/modules/pi-agent/application/sandbox-orchestrator";
import { getPiProfile } from "@/src/modules/pi-agent/domain/profiles";
import type {
  PiProfileId,
  PiSandbox,
  PiSandboxFile,
  PiSandboxMutationOptions,
  PiWorkspaceFileMutationReceipt,
  PiWorkspaceFileOperation,
} from "@/src/modules/pi-agent/domain/contracts";

const MAX_PATH_BYTES = 512;
const MAX_TEXT_BYTES = 1_500_000;
const MAX_PATCH_BYTES = 500_000;
const PROTECTED_SEGMENTS = new Set([".git", ".env", ".env.local"]);

type WorkspaceFileGatewayInput = {
  context: RequestContext;
  profile: PiProfileId;
  sandbox: PiSandbox;
  orchestrator: SandboxOrchestrator;
  mountId?: string;
  mountReadOnly?: boolean;
  protectedPaths?: string[];
};

export type PiWorkspaceFileGateway = {
  read(path: string): Promise<PiSandboxFile>;
  list(path?: string): Promise<string[]>;
  write(path: string, content: string, options?: PiSandboxMutationOptions): Promise<PiWorkspaceFileMutationReceipt>;
  applyPatch(path: string, oldText: string, newText: string, options?: PiSandboxMutationOptions): Promise<PiWorkspaceFileMutationReceipt>;
};

function pathValue(value: string, allowRoot = false): string {
  const path = value.trim();
  if ((!path && !allowRoot) || path.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(path) || path.includes("\\") || /[\x00-]/.test(path)) {
    throw new Error("PI_SANDBOX_PATH_INVALID");
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw new Error("PI_SANDBOX_PATH_INVALID");
  if (Buffer.byteLength(path, "utf8") > MAX_PATH_BYTES) throw new Error("PI_SANDBOX_PATH_TOO_LONG");
  return path;
}

function textValue(value: string, code: string, maxBytes = MAX_TEXT_BYTES): string {
  if (typeof value !== "string" || /[\x00]/.test(value) || Buffer.byteLength(value, "utf8") > maxBytes) throw new Error(code);
  return value;
}

function protectedPath(path: string, configured: Set<string>): boolean {
  const parts = path.split("/");
  return parts.some((part) => PROTECTED_SEGMENTS.has(part) || configured.has(part) || configured.has(path));
}

function receipt(operation: PiWorkspaceFileOperation, file: PiSandboxFile, beforeDigest?: string): PiWorkspaceFileMutationReceipt {
  return {
    status: "applied",
    operation: operation as Exclude<PiWorkspaceFileOperation, "list" | "read">,
    path: file.path,
    ...(beforeDigest ? { beforeDigest } : {}),
    afterDigest: file.digest,
    ...(file.version === undefined ? {} : { version: file.version }),
  };
}

export function createPiWorkspaceFileGateway(input: WorkspaceFileGatewayInput): PiWorkspaceFileGateway {
  const profile = getPiProfile(input.profile);
  const configuredProtectedPaths = new Set((input.protectedPaths ?? []).map((item) => pathValue(item)));
  const readOnly = input.mountReadOnly === true;
  const read = async (path: string): Promise<PiSandboxFile> => input.orchestrator.read(input.context, input.sandbox, pathValue(path));
  const list = async (path = ""): Promise<string[]> => input.orchestrator.list(input.context, input.sandbox, pathValue(path, true));
  const assertMutation = (path: string, content?: string): string => {
    if (!profile.canModifyWorkspace) throw new Error("PI_WORKSPACE_WRITE_NOT_ALLOWED");
    assertPiPermission(input.context, "pi:workspace:write");
    if (readOnly) throw new Error("PI_SANDBOX_MOUNT_READ_ONLY");
    const normalized = pathValue(path);
    if (protectedPath(normalized, configuredProtectedPaths)) throw new Error("PI_WORKSPACE_PROTECTED_PATH");
    if (content !== undefined) textValue(content, "PI_SANDBOX_CONTENT_INVALID");
    return normalized;
  };
  return {
    read,
    list,
    async write(path, content, options) {
      const normalized = assertMutation(path, content);
      const before = await input.orchestrator.read(input.context, input.sandbox, normalized).catch((error: unknown) => {
        if (error instanceof Error && error.message === "PI_SANDBOX_FILE_NOT_FOUND") return undefined;
        throw error;
      });
      try {
        const file = await input.orchestrator.write(input.context, input.sandbox, normalized, content, options);
        const verified = await input.orchestrator.read(input.context, input.sandbox, normalized);
        if (verified.digest !== file.digest || verified.content !== file.content || (file.version !== undefined && verified.version !== file.version)) {
          return { status: "unknown", operation: "replace", path: normalized, ...(before ? { beforeDigest: before.digest } : {}), failureCode: "PI_SANDBOX_READ_AFTER_WRITE_MISMATCH" };
        }
        return receipt(before ? "replace" : "create", verified, before?.digest);
      } catch (error) {
        if (error instanceof Error && ["PI_SANDBOX_FILE_DIGEST_MISMATCH", "PI_SANDBOX_FILE_VERSION_CONFLICT"].includes(error.message)) {
          return { status: "conflict", operation: "replace", path: normalized, ...(before ? { beforeDigest: before.digest } : {}), failureCode: error.message };
        }
        throw error;
      }
    },
    async applyPatch(path, oldText, newText, options) {
      const normalized = assertMutation(path);
      textValue(oldText, "PI_SANDBOX_PATCH_INVALID", MAX_PATCH_BYTES);
      textValue(newText, "PI_SANDBOX_PATCH_INVALID", MAX_PATCH_BYTES);
      const before = await read(normalized);
      try {
        const file = await input.orchestrator.applyPatch(input.context, input.sandbox, normalized, oldText, newText, { ...options, expectedDigest: options?.expectedDigest ?? before.digest, expectedVersion: options?.expectedVersion ?? before.version });
        const verified = await read(normalized);
        if (verified.digest !== file.digest || verified.content !== file.content || (file.version !== undefined && verified.version !== file.version)) return { status: "unknown", operation: "patch", path: normalized, beforeDigest: before.digest, failureCode: "PI_SANDBOX_READ_AFTER_WRITE_MISMATCH" };
        return receipt("patch", verified, before.digest);
      } catch (error) {
        if (error instanceof Error && ["PI_SANDBOX_FILE_DIGEST_MISMATCH", "PI_SANDBOX_FILE_VERSION_CONFLICT"].includes(error.message)) return { status: "conflict", operation: "patch", path: normalized, beforeDigest: before.digest, failureCode: error.message };
        throw error;
      }
    },
  };
}

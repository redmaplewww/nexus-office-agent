import { createHash, randomUUID } from "node:crypto";
import type {
  PiSandbox,
  PiCompiledEgressPolicy,
  PiSandboxFile,
  PiSandboxLimits,
  PiSandboxProvider,
  PiSandboxResult,
  PiSandboxSpec,
  PiSandboxUsage,
  PiWorkspaceMount,
  PiSandboxMutationOptions,
} from "@/src/modules/pi-agent/domain/contracts";
import { HttpSandboxSupervisorClient, RemoteMicroVMSandboxProvider } from "@/src/modules/pi-agent/infrastructure/microvm-sandbox";
import { createPiSandboxRunTokenIssuerFromEnv } from "@/src/modules/pi-agent/application/sandbox-token";

function normalizeSandboxPath(input: string): string {
  const value = input.trim();
  if (!value || value.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(value) || value.includes("\\") || /[\x00-]/.test(value)) throw new Error("PI_SANDBOX_PATH_INVALID");
  const parts = value.split("/");
  if (parts.some((part) => part === ".." || part === "." || part === "")) throw new Error("PI_SANDBOX_PATH_INVALID");
  const normalized = parts.join("/");
  if (Buffer.byteLength(normalized, "utf8") > 512) throw new Error("PI_SANDBOX_PATH_TOO_LONG");
  return normalized;
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

type VirtualFile = { content: string; version: number };

type VirtualState = {
  spec: PiSandboxSpec;
  files: Map<string, VirtualFile>;
  limits?: PiSandboxLimits;
  networkPolicy?: PiCompiledEgressPolicy;
  status: "running" | "terminating";
};

/**
 * Development/test provider. It never touches the host filesystem and never spawns a process.
 * Production must use the Firecracker/Kata provider behind the same interface.
 */
export class VirtualSandboxProvider implements PiSandboxProvider {
  readonly kind = "virtual" as const;
  private readonly states = new Map<string, VirtualState>();

  async create(spec: PiSandboxSpec, _signal?: AbortSignal): Promise<PiSandbox> {
    void _signal;
    const id = randomUUID();
    this.states.set(id, { spec, files: new Map(), limits: spec.limits, status: "running" });
    return {
      id,
      root: `virtual://${spec.tenantId}/${spec.sessionId}`,
      provider: "virtual",
      executionBoundary: "host",
      tenantId: spec.tenantId,
      actorId: spec.actorId,
      sessionId: spec.sessionId,
      workspaceId: spec.workspaceId,
      runId: spec.runId,
    };
  }

  private state(sandbox: PiSandbox): VirtualState {
    const state = this.states.get(sandbox.id);
    if (!state) throw new Error("PI_SANDBOX_NOT_FOUND");
    return state;
  }

  private activeState(sandbox: PiSandbox): VirtualState {
    const state = this.state(sandbox);
    if (state.status !== "running") throw new Error("PI_SANDBOX_NOT_RUNNING");
    return state;
  }

  async mountWorkspace(sandbox: PiSandbox, mount: PiWorkspaceMount, _signal?: AbortSignal): Promise<void> {
    void _signal;
    normalizeSandboxPath(mount.targetPath);
    if (!mount.sourceRef.trim()) throw new Error("PI_SANDBOX_MOUNT_INVALID");
    this.activeState(sandbox);
  }

  async setLimits(sandbox: PiSandbox, limits: PiSandboxLimits, _signal?: AbortSignal): Promise<void> {
    void _signal;
    this.activeState(sandbox).limits = limits;
  }

  async applyNetworkPolicy(sandbox: PiSandbox, policy: PiCompiledEgressPolicy, _signal?: AbortSignal): Promise<void> {
    void _signal;
    this.activeState(sandbox).networkPolicy = policy;
  }

  async read(sandbox: PiSandbox, path: string): Promise<PiSandboxFile> {
    const normalized = normalizeSandboxPath(path);
    const entry = this.activeState(sandbox).files.get(normalized);
    if (entry === undefined) throw new Error("PI_SANDBOX_FILE_NOT_FOUND");
    return { path: normalized, content: entry.content, digest: digest(entry.content), version: entry.version };
  }

  async list(sandbox: PiSandbox, path: string): Promise<string[]> {
    const prefix = path.trim() ? `${normalizeSandboxPath(path)}/` : "";
    const values = new Set<string>();
    for (const key of this.activeState(sandbox).files.keys()) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      values.add(rest.split("/")[0]);
    }
    return [...values].sort();
  }

  async write(sandbox: PiSandbox, path: string, content: string, options?: PiSandboxMutationOptions): Promise<PiSandboxFile> {
    const normalized = normalizeSandboxPath(path);
    if (Buffer.byteLength(content, "utf8") > 1_500_000) throw new Error("PI_SANDBOX_FILE_TOO_LARGE");
    const state = this.activeState(sandbox);
    const existing = state.files.get(normalized);
    if (options?.expectedDigest !== undefined && digest(existing?.content ?? "") !== options.expectedDigest) throw new Error("PI_SANDBOX_FILE_DIGEST_MISMATCH");
    if (options?.expectedVersion !== undefined && (existing?.version ?? 0) !== options.expectedVersion) throw new Error("PI_SANDBOX_FILE_VERSION_CONFLICT");
    const version = (existing?.version ?? 0) + 1;
    state.files.set(normalized, { content, version });
    const file = { path: normalized, content, digest: digest(content), version };
    const verified = await this.read(sandbox, normalized);
    if (verified.digest !== file.digest || verified.version !== file.version || verified.content !== content) throw new Error("PI_SANDBOX_READ_AFTER_WRITE_MISMATCH");
    return file;
  }

  async applyPatch(sandbox: PiSandbox, path: string, oldText: string, newText: string, options?: PiSandboxMutationOptions): Promise<PiSandboxFile> {
    const current = await this.read(sandbox, path);
    const first = current.content.indexOf(oldText);
    if (first < 0) throw new Error("PI_SANDBOX_PATCH_CONTEXT_NOT_FOUND");
    if (current.content.indexOf(oldText, first + oldText.length) >= 0) throw new Error("PI_SANDBOX_PATCH_CONTEXT_AMBIGUOUS");
    return this.write(sandbox, current.path, current.content.slice(0, first) + newText + current.content.slice(first + oldText.length), {
      ...options,
      expectedDigest: options?.expectedDigest ?? current.digest,
      expectedVersion: options?.expectedVersion ?? current.version,
    });
  }

  async run(sandbox?: PiSandbox): Promise<PiSandboxResult> {
    if (sandbox) this.activeState(sandbox);
    return {
      ok: false,
      output: "当前开发沙盒是无进程虚拟沙盒；生产环境必须切换到 Firecracker/Kata Runner。",
      exitCode: 126,
      errorCode: "PI_SANDBOX_EXECUTION_DISABLED",
    };
  }

  async snapshot(sandbox: PiSandbox): Promise<{ files: PiSandboxFile[]; diff: string; digest: string }> {
    const files = [...this.activeState(sandbox).files.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([path, file]) => ({ path, content: file.content, digest: digest(file.content), version: file.version }));
    const serialized = JSON.stringify(files);
    return { files, diff: files.map((file) => `+++ ${file.path}\n${file.content}`).join("\n"), digest: digest(serialized) };
  }

  async collectUsage(sandbox: PiSandbox): Promise<PiSandboxUsage> {
    const state = this.activeState(sandbox);
    const diskBytes = [...state.files.values()].reduce((sum, file) => sum + Buffer.byteLength(file.content, "utf8"), 0);
    return { cpuMillis: 0, memoryBytesPeak: 0, pidsPeak: 0, diskBytes, outputBytes: 0, collectedAt: new Date().toISOString() };
  }

  async terminate(sandbox: PiSandbox): Promise<void> {
    const state = this.state(sandbox);
    if (state.status === "running") state.status = "terminating";
  }

  async destroy(sandbox: PiSandbox): Promise<void> {
    this.states.delete(sandbox.id);
  }

  async verifyDestroyed(sandbox: PiSandbox): Promise<boolean> {
    return !this.states.has(sandbox.id);
  }
}

export class FailClosedSandboxProvider implements PiSandboxProvider {
  readonly kind = "unavailable" as const;
  private unavailable(): never {
    throw new Error("PI_SANDBOX_PROVIDER_UNAVAILABLE");
  }

  create(): Promise<PiSandbox> { return this.unavailable(); }
  mountWorkspace(): Promise<void> { return this.unavailable(); }
  setLimits(): Promise<void> { return this.unavailable(); }
  applyNetworkPolicy(): Promise<void> { return this.unavailable(); }
  read(): Promise<PiSandboxFile> { return this.unavailable(); }
  list(): Promise<string[]> { return this.unavailable(); }
  write(): Promise<PiSandboxFile> { return this.unavailable(); }
  applyPatch(): Promise<PiSandboxFile> { return this.unavailable(); }
  run(): Promise<PiSandboxResult> { return this.unavailable(); }
  snapshot(): Promise<{ files: PiSandboxFile[]; diff: string; digest: string }> { return this.unavailable(); }
  collectUsage(): Promise<PiSandboxUsage> { return this.unavailable(); }
  terminate(): Promise<void> { return this.unavailable(); }
  destroy(): Promise<void> { return this.unavailable(); }
  verifyDestroyed(): Promise<boolean> { return this.unavailable(); }
}

export function createPiSandboxProvider(): PiSandboxProvider {
  if (process.env.NEXUS_PI_SANDBOX_PROVIDER === "virtual" && process.env.NODE_ENV !== "production") {
    return new VirtualSandboxProvider();
  }
  const requested = process.env.NEXUS_PI_SANDBOX_PROVIDER;
  const endpoint = process.env.NEXUS_PI_SANDBOX_ENDPOINT;
  if ((requested === "firecracker" || requested === "kata") && endpoint) {
    try {
      return new RemoteMicroVMSandboxProvider(requested, new HttpSandboxSupervisorClient(endpoint, { tokenIssuer: createPiSandboxRunTokenIssuerFromEnv() }));
    } catch {
      return new FailClosedSandboxProvider();
    }
  }
  return new FailClosedSandboxProvider();
}

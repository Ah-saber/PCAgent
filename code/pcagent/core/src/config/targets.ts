import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, posix } from "node:path";
import type { ComputeTarget, RemoteEnvironmentSpec } from "../types.ts";

/**
 * Default RTX 5090 Compute Targets mirrored from docs/agents/environment.md.
 * Note: SSH aliases contain `#` as part of the hostname alias, NOT a comment.
 */
export const DEFAULT_COMPUTE_TARGETS: readonly ComputeTarget[] = [
  {
    id: "benzhuang_5090",
    name: "单卡 RTX 5090 (benzhuang_5090#gpu)",
    sshAlias: "benzhuang_5090#gpu",
    host: "172.29.27.146",
    port: 12022,
    username: "benzhuangzhang",
    identityFile: "~/.ssh/id_rsa_zbz",
    remoteWorkRoot: "/media/benzhuangzhang/work_disk/PCAgent",
    remoteNedoDir: "/media/benzhuangzhang/work_disk/PCAgent/nedo",
    condaBin: "/media/benzhuangzhang/work_disk/miniconda3/bin/conda",
    condaEnv: "nedo",
    pythonBin: "/media/benzhuangzhang/work_disk/miniconda3/envs/nedo/bin/python",
    environments: {
      nedo: {
        key: "nedo",
        label: "NeDO Solver (CUDA 12.8)",
        condaBin: "/media/benzhuangzhang/work_disk/miniconda3/bin/conda",
        condaEnv: "nedo",
        pythonBin: "/media/benzhuangzhang/work_disk/miniconda3/envs/nedo/bin/python",
        repoDir: "/media/benzhuangzhang/work_disk/PCAgent/nedo",
        role: "Cloth/Elastic forward solver & CMA-ES calibration",
      },
      "pcagent-inv": {
        key: "pcagent-inv",
        label: "Real2Sim Observation Frontend (PhysTwin)",
        condaBin: "/media/benzhuangzhang/work_disk/miniconda3/bin/conda",
        condaEnv: "pcagent-inv",
        pythonBin: "/media/benzhuangzhang/work_disk/miniconda3/envs/pcagent-inv/bin/python",
        repoDir: "/media/benzhuangzhang/work_disk/PCAgent/PhysTwin",
        role: "RGB-D segmentation, 3D point tracking & inverse prior extraction",
      },
    },
    defaultGpuId: 0,
    gpuCountHint: 1,
    description: "单卡 RTX 5090 (sm_120 / CUDA 12.8)，conda 位于数据盘",
    builtin: true,
  },
  {
    id: "5090_media",
    name: "双卡 RTX 5090 (5090_media#gpu)",
    sshAlias: "5090_media#gpu",
    host: "10.8.176.69",
    port: 12022,
    username: "zhangbenzhuang",
    identityFile: "~/.ssh/id_rsa_zbz",
    remoteWorkRoot: "/mnt/bzzhang/PCAgent",
    remoteNedoDir: "/mnt/bzzhang/PCAgent/nedo",
    condaBin: "/data/zhangbenzhuang/miniconda3/bin/conda",
    condaEnv: "nedo",
    pythonBin: "/data/zhangbenzhuang/miniconda3/envs/nedo/bin/python",
    environments: {
      nedo: {
        key: "nedo",
        label: "NeDO Solver (CUDA 12.8)",
        condaBin: "/data/zhangbenzhuang/miniconda3/bin/conda",
        condaEnv: "nedo",
        pythonBin: "/data/zhangbenzhuang/miniconda3/envs/nedo/bin/python",
        repoDir: "/mnt/bzzhang/PCAgent/nedo",
        role: "Cloth/Elastic forward solver & CMA-ES calibration",
      },
      "pcagent-inv": {
        key: "pcagent-inv",
        label: "Real2Sim Observation Frontend (PhysTwin)",
        condaBin: "/data/zhangbenzhuang/miniconda3/bin/conda",
        condaEnv: "pcagent-inv",
        pythonBin: "/data/zhangbenzhuang/miniconda3/envs/pcagent-inv/bin/python",
        repoDir: "/mnt/bzzhang/PCAgent/PhysTwin",
        role: "RGB-D segmentation, 3D point tracking & inverse prior extraction",
      },
    },
    defaultGpuId: 0,
    gpuCountHint: 2,
    description: "双卡 RTX 5090 (GPU 0-1, sm_120 / CUDA 12.8)",
    builtin: true,
  },
  {
    id: "media_5090_8",
    name: "八卡 RTX 5090 (media_5090_8#gpu)",
    sshAlias: "media_5090_8#gpu",
    host: "10.8.176.60",
    port: 12022,
    username: "bzzhang",
    identityFile: "~/.ssh/id_rsa_zbz",
    remoteWorkRoot: "/data/home/bzzhang/PCAgent",
    remoteNedoDir: "/data/home/bzzhang/PCAgent/nedo",
    condaBin: "/data/home/bzzhang/miniconda3/bin/conda",
    condaEnv: "nedo",
    pythonBin: "/data/home/bzzhang/miniconda3/envs/nedo/bin/python",
    environments: {
      nedo: {
        key: "nedo",
        label: "NeDO Solver (CUDA 12.8)",
        condaBin: "/data/home/bzzhang/miniconda3/bin/conda",
        condaEnv: "nedo",
        pythonBin: "/data/home/bzzhang/miniconda3/envs/nedo/bin/python",
        repoDir: "/data/home/bzzhang/PCAgent/nedo",
        role: "Cloth/Elastic forward solver & CMA-ES calibration",
      },
      "pcagent-inv": {
        key: "pcagent-inv",
        label: "Real2Sim Observation Frontend (PhysTwin)",
        condaBin: "/data/home/bzzhang/miniconda3/bin/conda",
        condaEnv: "pcagent-inv",
        pythonBin: "/data/home/bzzhang/miniconda3/envs/pcagent-inv/bin/python",
        repoDir: "/data/home/bzzhang/PCAgent/PhysTwin",
        role: "RGB-D segmentation, 3D point tracking & inverse prior extraction",
      },
      blender: {
        key: "blender",
        label: "Blender 5.2 LTS Headless Cycles (OptiX)",
        blenderBin: "/data/home/bzzhang/PCAgent/blender-5.2/blender",
        repoDir: "/data/home/bzzhang/PCAgent/blender-5.2",
        role: "Headless bpy modeling, Cycles OptiX rendering, GLB export & visual QA",
      },
    },
    defaultGpuId: 0,
    gpuCountHint: 8,
    description: "八卡 RTX 5090 (GPU 0-7, sm_120 / CUDA 12.8)",
    builtin: true,
  },
];

export function resolveTargetEnvironment(target: ComputeTarget, envKey = "nedo"): RemoteEnvironmentSpec {
  const key = (envKey || "nedo").trim() || "nedo";
  const configured = target.environments?.[key];
  if (configured) {
    const condaBin = configured.condaBin ?? target.condaBin;
    let pythonBin = configured.pythonBin;
    if (!pythonBin && condaBin && configured.condaEnv) {
      const condaBase = posix.dirname(posix.dirname(condaBin));
      pythonBin = posix.join(condaBase, "envs", configured.condaEnv, "bin", "python");
    }
    return {
      ...configured,
      key,
      condaBin,
      pythonBin,
      repoDir:
        configured.repoDir ??
        (key === "nedo"
          ? target.remoteNedoDir
          : posix.join(target.remoteWorkRoot, key === "pcagent-inv" ? "PhysTwin" : key)),
    };
  }

  if (key === "nedo") {
    let pythonBin = target.pythonBin;
    if (!pythonBin && target.condaBin && target.condaEnv) {
      const condaBase = posix.dirname(posix.dirname(target.condaBin));
      pythonBin = posix.join(condaBase, "envs", target.condaEnv, "bin", "python");
    }
    return {
      key: "nedo",
      label: "NeDO Solver",
      condaBin: target.condaBin,
      condaEnv: target.condaEnv ?? "nedo",
      pythonBin,
      repoDir: target.remoteNedoDir,
      role: "NeDO inference, render, train & CMA-ES calibration",
    };
  }

  let derivedPython: string | undefined;
  if (target.condaBin) {
    const condaBase = posix.dirname(posix.dirname(target.condaBin));
    derivedPython = posix.join(condaBase, "envs", key, "bin", "python");
  }
  return {
    key,
    label: key === "pcagent-inv" ? "Real2Sim Observation Frontend (PhysTwin)" : key,
    condaBin: target.condaBin,
    condaEnv: key,
    pythonBin: derivedPython,
    repoDir: posix.join(target.remoteWorkRoot, key === "pcagent-inv" ? "PhysTwin" : key),
  };
}

export interface ParsedSshHostConfig {
  hostAlias: string;
  hostname?: string;
  port?: number;
  user?: string;
  identityFile?: string;
}

/**
 * Parse ~/.ssh/config safely WITHOUT stripping `#` inside Host alias tokens.
 * Only full-line comments starting with `#` (after optional leading whitespace) are ignored.
 */
export function parseSshConfigText(text: string): Map<string, ParsedSshHostConfig> {
  const result = new Map<string, ParsedSshHostConfig>();
  let activeAliases: string[] = [];

  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const match = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)\s*(?:=|\s+)\s*(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const value = match[2].trim().replace(/^"(.*)"$/, "$1");

    if (key === "host") {
      activeAliases = value.split(/\s+/).filter(Boolean);
      for (const alias of activeAliases) {
        if (!result.has(alias)) {
          result.set(alias, { hostAlias: alias });
        }
      }
      continue;
    }

    for (const alias of activeAliases) {
      const entry = result.get(alias);
      if (!entry) continue;
      if (key === "hostname" && !entry.hostname) entry.hostname = value;
      else if (key === "port" && !entry.port) {
        const parsedPort = Number.parseInt(value, 10);
        if (Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
          entry.port = parsedPort;
        }
      } else if (key === "user" && !entry.user) entry.user = value;
      else if (key === "identityfile" && !entry.identityFile) entry.identityFile = value;
    }
  }

  return result;
}

export function resolveHomePath(rawPath: string): string {
  if (rawPath === "~") return homedir();
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return join(homedir(), rawPath.slice(2));
  }
  return rawPath;
}

export function resolveTargetSshConnection(
  target: ComputeTarget,
  sshConfigPath = join(homedir(), ".ssh", "config"),
): { host: string; port: number; username: string; identityFile?: string } {
  let fromConfig: ParsedSshHostConfig | undefined;
  try {
    if (existsSync(sshConfigPath)) {
      const parsed = parseSshConfigText(readFileSync(sshConfigPath, "utf8"));
      fromConfig = parsed.get(target.sshAlias);
    }
  } catch {
    // Reading ~/.ssh/config may be restricted in sandboxed environments; fall back to target fields.
  }

  const host = fromConfig?.hostname ?? target.host ?? target.sshAlias;
  const port = fromConfig?.port ?? target.port ?? 22;
  const username = fromConfig?.user ?? target.username ?? "root";
  const rawIdentity = fromConfig?.identityFile ?? target.identityFile;
  const identityFile = rawIdentity ? resolveHomePath(rawIdentity) : undefined;
  return { host, port, username, identityFile };
}

export class ComputeTargetStore {
  private readonly filePath: string;

  constructor(stateDir: string) {
    this.filePath = join(stateDir, "targets.json");
  }

  list(): ComputeTarget[] {
    const custom = this.readCustom();
    const byId = new Map<string, ComputeTarget>();
    for (const builtin of DEFAULT_COMPUTE_TARGETS) {
      byId.set(builtin.id, { ...builtin });
    }
    for (const item of custom) {
      byId.set(item.id, item);
    }
    return [...byId.values()];
  }

  get(id: string): ComputeTarget | undefined {
    return this.list().find((t) => t.id === id || t.sshAlias === id);
  }

  upsert(target: ComputeTarget): ComputeTarget {
    if (!target.id.trim()) throw new Error("Target id is required");
    if (!target.sshAlias.trim()) throw new Error("Target sshAlias is required");
    if (!target.remoteWorkRoot.trim()) throw new Error("Target remoteWorkRoot is required");
    const custom = this.readCustom().filter((item) => item.id !== target.id);
    custom.push(target);
    this.writeCustom(custom);
    return target;
  }

  remove(id: string): boolean {
    const custom = this.readCustom();
    const next = custom.filter((item) => item.id !== id);
    if (next.length === custom.length) return false;
    this.writeCustom(next);
    return true;
  }

  private readCustom(): ComputeTarget[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeCustom(targets: ComputeTarget[]): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, JSON.stringify(targets, null, 2), "utf8");
  }
}

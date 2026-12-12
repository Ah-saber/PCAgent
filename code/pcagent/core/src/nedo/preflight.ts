import { posix } from "node:path";
import type {
  ComputeTarget,
  GpuDeviceInfo,
  GpuProcessInfo,
  PreflightCheckItem,
  PreflightReport,
  ReadinessStatus,
} from "../types.ts";
import { shellQuotePosix } from "../transport/ssh-transport.ts";
import type { RemoteTransport } from "../transport/types.ts";

const MARKER_GPU = "===PCAGENT_GPU===";
const MARKER_APPS = "===PCAGENT_GPU_APPS===";
const MARKER_FS = "===PCAGENT_FS===";
const MARKER_PY = "===PCAGENT_PY===";

export function resolveRemotePythonCandidate(target: ComputeTarget): string {
  if (target.pythonBin) return target.pythonBin;
  if (target.condaBin && target.condaEnv) {
    const condaBase = posix.dirname(posix.dirname(target.condaBin));
    return posix.join(condaBase, "envs", target.condaEnv, "bin", "python");
  }
  return "python3";
}

/**
 * Build a strictly READ-ONLY bash probe script executed in a single SSH round trip.
 * Never installs packages, never creates or modifies files, never touches GPU processes.
 */
export function buildReadOnlyPreflightScript(target: ComputeTarget, gpuId: number): string {
  const nedoDir = target.remoteNedoDir;
  const datasetsDir = posix.join(posix.dirname(nedoDir), "datasets");
  const examplesDir = posix.join(posix.dirname(nedoDir), "nedo-examples");
  const pythonCandidate = resolveRemotePythonCandidate(target);

  const pyProbe = [
    "import json, sys",
    "out = {'python': sys.executable, 'version': '.'.join(map(str, sys.version_info[:3])), 'packages': {}, 'cuda_ok': False, 'cuda_error': None, 'warp_ok': False, 'warp_error': None}",
    "for mod in ['torch', 'warp', 'trimesh', 'numpy', 'scipy', 'yaml', 'pyvista', 'imageio_ffmpeg', 'smplx']:",
    "    try:",
    "        m = __import__(mod)",
    "        out['packages'][mod] = getattr(m, '__version__', 'installed')",
    "    except Exception as e:",
    "        out['packages'][mod] = None",
    "try:",
    "    import torch",
    "    if torch.cuda.is_available():",
    "        x = torch.ones(4, device='cuda')",
    "        _ = float(x.sum().item())",
    "        out['cuda_ok'] = True",
    "        out['cuda_device'] = torch.cuda.get_device_name(0)",
    "        out['cuda_cap'] = list(torch.cuda.get_device_capability(0))",
    "    else:",
    "        out['cuda_error'] = 'torch.cuda.is_available() is False'",
    "except Exception as e:",
    "    out['cuda_error'] = f'{type(e).__name__}: {e}'",
    "try:",
    "    import warp as wp",
    "    wp.init()",
    "    arr = wp.zeros(4, dtype=float, device='cuda')",
    "    out['warp_ok'] = arr is not None",
    "except Exception as e:",
    "    out['warp_error'] = f'{type(e).__name__}: {e}'",
    "print(json.dumps(out))",
  ].join("\n");

  return [
    `echo ${shellQuotePosix(MARKER_GPU)}`,
    `if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-gpu=index,uuid,name,compute_cap,driver_version,memory.total,memory.used,memory.free,utilization.gpu --format=csv,noheader,nounits 2>&1; else echo "NO_NVIDIA_SMI"; fi`,
    `echo ${shellQuotePosix(MARKER_APPS)}`,
    `if command -v nvidia-smi >/dev/null 2>&1; then nvidia-smi --query-compute-apps=gpu_uuid,pid,process_name,used_memory --format=csv,noheader,nounits 2>/dev/null || true; fi`,
    `echo ${shellQuotePosix(MARKER_FS)}`,
    `echo "NEDO_DIR_EXISTS=$([ -d ${shellQuotePosix(nedoDir)} ] && echo 1 || echo 0)"`,
    `echo "INFER_PY=$([ -f ${shellQuotePosix(posix.join(nedoDir, "infer.py"))} ] && echo 1 || echo 0)"`,
    `echo "RENDER_PY=$([ -f ${shellQuotePosix(posix.join(nedoDir, "render.py"))} ] && echo 1 || echo 0)"`,
    `echo "TRAIN_PY=$([ -f ${shellQuotePosix(posix.join(nedoDir, "train.py"))} ] && echo 1 || echo 0)"`,
    `echo "WEIGHTS=$(ls ${shellQuotePosix(posix.join(nedoDir, "checkpoints"))}/*.pt 2>/dev/null | tr '\\n' ',' || true)"`,
    `echo "EXAMPLES_EXISTS=$([ -d ${shellQuotePosix(examplesDir)} ] && echo 1 || echo 0)"`,
    `echo "DS_SMPL=$([ -d ${shellQuotePosix(posix.join(datasetsDir, "SMPL_python_v.1.1.0"))} ] && echo 1 || echo 0)"`,
    `echo "DS_HOOD=$([ -d ${shellQuotePosix(posix.join(datasetsDir, "hood_data"))} ] && echo 1 || echo 0)"`,
    `echo "DS_CCRAFT=$([ -d ${shellQuotePosix(posix.join(datasetsDir, "ccraft_data"))} ] && echo 1 || echo 0)"`,
    `echo "DS_VTO=$([ -d ${shellQuotePosix(posix.join(datasetsDir, "vto-dataset"))} ] && echo 1 || echo 0)"`,
    `echo "TMUX=$(command -v tmux >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `echo "DISK_FREE_GB=$(df -BG ${shellQuotePosix(target.remoteWorkRoot)} 2>/dev/null | tail -1 | awk '{print $4}' | tr -d 'G' || df -BG $HOME | tail -1 | awk '{print $4}' | tr -d 'G')"`,
    `echo "PY_CANDIDATE=${pythonCandidate}"`,
    `echo "PY_EXISTS=$([ -x ${shellQuotePosix(pythonCandidate)} ] || command -v ${shellQuotePosix(pythonCandidate)} >/dev/null 2>&1 && echo 1 || echo 0)"`,
    `echo ${shellQuotePosix(MARKER_PY)}`,
    `if [ -x ${shellQuotePosix(pythonCandidate)} ] || command -v ${shellQuotePosix(pythonCandidate)} >/dev/null 2>&1; then CUDA_VISIBLE_DEVICES=${gpuId} ${shellQuotePosix(pythonCandidate)} -c ${shellQuotePosix(pyProbe)} 2>&1; else echo '{"missing":true}'; fi`,
  ].join("\n");
}

function splitSections(raw: string): { gpu: string; apps: string; fs: string; py: string } {
  const idxGpu = raw.indexOf(MARKER_GPU);
  const idxApps = raw.indexOf(MARKER_APPS);
  const idxFs = raw.indexOf(MARKER_FS);
  const idxPy = raw.indexOf(MARKER_PY);
  return {
    gpu: idxGpu >= 0 && idxApps > idxGpu ? raw.slice(idxGpu + MARKER_GPU.length, idxApps).trim() : "",
    apps: idxApps >= 0 && idxFs > idxApps ? raw.slice(idxApps + MARKER_APPS.length, idxFs).trim() : "",
    fs: idxFs >= 0 && idxPy > idxFs ? raw.slice(idxFs + MARKER_FS.length, idxPy).trim() : "",
    py: idxPy >= 0 ? raw.slice(idxPy + MARKER_PY.length).trim() : "",
  };
}

function parseGpuSection(gpuText: string, appsText: string): { gpus: GpuDeviceInfo[]; hasNvidiaSmi: boolean } {
  if (!gpuText || gpuText.includes("NO_NVIDIA_SMI")) {
    return { gpus: [], hasNvidiaSmi: false };
  }

  const byUuid = new Map<string, GpuDeviceInfo>();
  const gpus: GpuDeviceInfo[] = [];

  for (const line of gpuText.split(/\r?\n/)) {
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 9) continue;
    const index = Number.parseInt(parts[0], 10);
    if (!Number.isFinite(index)) continue;
    const uuid = parts[1];
    const info: GpuDeviceInfo = {
      index,
      name: parts[2],
      computeCap: parts[3],
      driverVersion: parts[4],
      memoryTotalMiB: Number.parseFloat(parts[5]) || 0,
      memoryUsedMiB: Number.parseFloat(parts[6]) || 0,
      memoryFreeMiB: Number.parseFloat(parts[7]) || 0,
      utilizationPct: Number.parseFloat(parts[8]) || 0,
      processes: [],
    };
    gpus.push(info);
    byUuid.set(uuid, info);
  }

  for (const line of appsText.split(/\r?\n/)) {
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length < 4) continue;
    const gpu = byUuid.get(parts[0]);
    const pid = Number.parseInt(parts[1], 10);
    if (!gpu || !Number.isFinite(pid)) continue;
    const proc: GpuProcessInfo = {
      pid,
      processName: parts[2],
      usedMemoryMiB: Number.parseFloat(parts[3]) || 0,
    };
    gpu.processes.push(proc);
  }

  return { gpus, hasNvidiaSmi: true };
}

function parseKvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      out[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
    }
  }
  return out;
}

function combineTierStatus(checks: PreflightCheckItem[], tier: "ready_infer" | "ready_render" | "ready_train"): ReadinessStatus {
  const relevant = checks.filter((c) => c.tier === tier || c.tier === "general");
  if (relevant.some((c) => c.severity === "FAIL")) return "FAIL";
  if (relevant.some((c) => c.severity === "WARN")) return "WARN";
  return "PASS";
}

export function parsePreflightOutput(
  target: ComputeTarget,
  gpuId: number,
  rawStdout: string,
  checkedAt = new Date().toISOString(),
): PreflightReport {
  const sections = splitSections(rawStdout);
  const { gpus, hasNvidiaSmi } = parseGpuSection(sections.gpu, sections.apps);
  const fsMap = parseKvLines(sections.fs);
  const checks: PreflightCheckItem[] = [];

  if (!hasNvidiaSmi || gpus.length === 0) {
    checks.push({
      id: "nvidia_gpu",
      tier: "general",
      severity: "FAIL",
      message: "未检测到 NVIDIA GPU 或 nvidia-smi 不可用",
      evidence: sections.gpu || "empty",
      hint: "确认目标服务器已安装 NVIDIA 驱动且当前用户可访问 GPU 设备。",
    });
  } else {
    const selected = gpus.find((g) => g.index === gpuId);
    if (!selected) {
      checks.push({
        id: "gpu_index",
        tier: "general",
        severity: "FAIL",
        message: `指定的 GPU 卡号 ${gpuId} 不存在（共 ${gpus.length} 张卡）`,
        evidence: gpus.map((g) => `GPU ${g.index}: ${g.name}`).join("; "),
        hint: `请选择 0..${gpus.length - 1} 范围内的可用卡号。`,
      });
    } else {
      const freeGiB = selected.memoryFreeMiB / 1024;
      checks.push({
        id: "gpu_selected",
        tier: "general",
        severity: freeGiB < 4 ? "WARN" : "PASS",
        message: `GPU ${selected.index}: ${selected.name} (sm_${selected.computeCap.replace(".", "")})，可用显存 ${freeGiB.toFixed(1)} / ${(selected.memoryTotalMiB / 1024).toFixed(1)} GiB`,
        evidence: `driver=${selected.driverVersion}, active_procs=${selected.processes.length}`,
        hint: freeGiB < 4 ? "当前卡空闲显存偏低，建议切换其他空闲卡或等待现有进程释放显存。" : undefined,
      });
    }
  }

  // Parse Python JSON output (pick last JSON line in case Warp printed banner lines before JSON)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pyInfo: any = null;
  for (const line of sections.py.split(/\r?\n/).reverse()) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        pyInfo = JSON.parse(trimmed);
        break;
      } catch {
        // continue
      }
    }
  }

  const nedoExists = fsMap.NEDO_DIR_EXISTS === "1" && fsMap.INFER_PY === "1";
  const weightsList = (fsMap.WEIGHTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  checks.push({
    id: "nedo_repo",
    tier: "ready_infer",
    severity: nedoExists ? "PASS" : "FAIL",
    message: nedoExists ? `已发现 NeDO 代码与入口 (${target.remoteNedoDir})` : `未在 ${target.remoteNedoDir} 找到 NeDO 仓库`,
    evidence: nedoExists ? `weights=${weightsList.length}` : "missing infer.py",
    hint: nedoExists ? undefined : `可让模型通过带审批的 ssh_exec 克隆 https://github.com/zhojyu/nedo.git 到 ${target.remoteNedoDir}。`,
  });

  if (nedoExists) {
    checks.push({
      id: "nedo_weights",
      tier: "ready_infer",
      severity: weightsList.length > 0 ? "PASS" : "WARN",
      message: weightsList.length > 0 ? `已检测到 ${weightsList.length} 个预训练权重` : "checkpoints/ 目录下暂无 .pt 权重",
      evidence: weightsList.join(", "),
      hint: weightsList.length > 0 ? undefined : "官方仓库自带 checkpoints/2026-12-05.pt，确认克隆完整或手动上传权重。",
    });
  }

  if (!pyInfo || pyInfo.missing) {
    checks.push({
      id: "python_env",
      tier: "ready_infer",
      severity: "FAIL",
      message: `目标 Python 环境不存在: ${fsMap.PY_CANDIDATE ?? resolveRemotePythonCandidate(target)}`,
      hint: "可让模型依据服务器 Conda/uv 现状拟定创建 NeDO 环境的命令（针对 RTX 5090 sm_120 需 CUDA 12.8+ PyTorch 与兼容 Warp）。",
    });
  } else {
    const pkgs = (pyInfo.packages ?? {}) as Record<string, string | null>;
    const missingCore = ["torch", "warp", "trimesh", "numpy", "scipy", "yaml"].filter((k) => !pkgs[k]);
    checks.push({
      id: "python_core_deps",
      tier: "ready_infer",
      severity: missingCore.length === 0 ? "PASS" : "FAIL",
      message:
        missingCore.length === 0
          ? `Python ${pyInfo.version} 核心依赖齐全 (torch ${pkgs.torch}, warp ${pkgs.warp})`
          : `Python ${pyInfo.version} 缺少核心依赖: ${missingCore.join(", ")}`,
      evidence: pyInfo.python,
      hint: missingCore.length === 0 ? undefined : `缺包 ${missingCore.join(", ")}；可让模型通过审批命令补装。`,
    });

    checks.push({
      id: "torch_cuda_sm120",
      tier: "ready_infer",
      severity: pyInfo.cuda_ok ? "PASS" : "FAIL",
      message: pyInfo.cuda_ok
        ? `PyTorch CUDA 实测通过 (${pyInfo.cuda_device}, cap ${Array.isArray(pyInfo.cuda_cap) ? pyInfo.cuda_cap.join(".") : "?"})`
        : `PyTorch CUDA 实测失败: ${pyInfo.cuda_error ?? "unknown"}`,
      evidence: pyInfo.cuda_error ?? undefined,
      hint: pyInfo.cuda_ok
        ? undefined
        : "RTX 5090 (sm_120) 需要支持 sm_120 的 PyTorch CUDA 12.8+ wheel，请检查当前环境的 PyTorch/CUDA 版本。",
    });

    checks.push({
      id: "warp_cuda",
      tier: "ready_infer",
      severity: pyInfo.warp_ok ? "PASS" : "FAIL",
      message: pyInfo.warp_ok ? "NVIDIA Warp CUDA 初始化实测通过" : `Warp CUDA 实测失败: ${pyInfo.warp_error ?? "unknown"}`,
      evidence: pyInfo.warp_error ?? undefined,
      hint: pyInfo.warp_ok ? undefined : "请确认已安装匹配 CUDA 12 的 warp-lang wheel 并且显卡驱动兼容。",
    });

    // Render tier
    const missingRender = ["pyvista", "imageio_ffmpeg"].filter((k) => !pkgs[k]);
    checks.push({
      id: "render_deps",
      tier: "ready_render",
      severity: missingRender.length === 0 && fsMap.RENDER_PY === "1" ? "PASS" : "WARN",
      message:
        missingRender.length === 0
          ? "远端离线渲染依赖就绪 (pyvista + imageio-ffmpeg)"
          : `远端离线渲染缺可选包: ${missingRender.join(", ")}（不影响本地浏览器 Three.js 3D 回放）`,
      hint:
        missingRender.length === 0
          ? undefined
          : "如需远端生成 rollout.mp4，可通过审批命令安装 `pip install pyvista imageio-ffmpeg`。",
    });

    // Train tier
    const missingTrainPkgs = pkgs.smplx ? [] : ["smplx"];
    const missingDatasets: string[] = [];
    if (fsMap.DS_SMPL !== "1") missingDatasets.push("SMPL_python_v.1.1.0");
    if (fsMap.DS_HOOD !== "1") missingDatasets.push("hood_data");
    if (fsMap.DS_CCRAFT !== "1") missingDatasets.push("ccraft_data");
    if (fsMap.DS_VTO !== "1") missingDatasets.push("vto-dataset");

    checks.push({
      id: "train_smplx",
      tier: "ready_train",
      severity: missingTrainPkgs.length === 0 && fsMap.TRAIN_PY === "1" ? "PASS" : "FAIL",
      message: missingTrainPkgs.length === 0 ? "训练依赖 smplx 已安装" : "训练缺少依赖: smplx",
      hint: missingTrainPkgs.length === 0 ? undefined : "可经审批安装 `pip install smplx>=0.1.28`。",
    });

    checks.push({
      id: "train_datasets",
      tier: "ready_train",
      severity: missingDatasets.length === 0 ? "PASS" : "FAIL",
      message:
        missingDatasets.length === 0
          ? "NeDO 四套外部训练数据集已就绪"
          : `缺少训练数据集: ${missingDatasets.join(", ")}`,
      evidence: `datasets_dir=${posix.join(posix.dirname(target.remoteNedoDir), "datasets")}`,
      hint:
        missingDatasets.length === 0
          ? undefined
          : "训练需在 nedo/ 同级 datasets/ 放入 hood_data、ccraft_data、vto-dataset 以及需官网手动注册同意非商业许可的 SMPL_python_v.1.1.0（不可自动拉取）。",
    });
  }

  if (fsMap.TMUX !== "1") {
    checks.push({
      id: "tmux_available",
      tier: "general",
      severity: "WARN",
      message: "未检测到 tmux，后台长任务将回退至 nohup 保活模式",
      hint: "推荐安装 tmux 以便独立终端挂接观察长时训练。",
    });
  }

  const ready_infer = combineTierStatus(checks, "ready_infer");
  const ready_render = ready_infer === "FAIL" ? "FAIL" : combineTierStatus(checks, "ready_render");
  const ready_train = ready_infer === "FAIL" ? "FAIL" : combineTierStatus(checks, "ready_train");

  return {
    targetId: target.id,
    sshAlias: target.sshAlias,
    checkedAt,
    gpuId,
    gpus,
    readiness: { ready_infer, ready_render, ready_train },
    checks,
    resolvedPython: pyInfo?.python ?? fsMap.PY_CANDIDATE,
    resolvedNedoDir: target.remoteNedoDir,
  };
}

export async function runGpuPreflight(
  target: ComputeTarget,
  transport: RemoteTransport,
  gpuId = target.defaultGpuId,
): Promise<PreflightReport> {
  const script = buildReadOnlyPreflightScript(target, gpuId);
  const res = await transport.exec(target, script, { timeoutMs: 45_000 });
  if (res.exitCode !== 0 && !res.stdout.includes(MARKER_GPU)) {
    throw new Error(`SSH preflight failed on ${target.sshAlias} (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return parsePreflightOutput(target, gpuId, res.stdout);
}

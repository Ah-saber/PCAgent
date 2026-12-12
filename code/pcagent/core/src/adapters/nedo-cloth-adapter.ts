import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompiledSolverBundle, PhysicalModelIR } from "../types.ts";
import { validatePhysicalModelIR } from "../model/ir-validator.ts";
import { inspectAsset } from "../nedo/asset-inspector.ts";
import { writeNpzBuffer, type NpzArraySpec } from "../nedo/npz-writer.ts";
import type { CompileSolverOptions, SolverAdapter } from "./types.ts";

function flattenVec3(points: number[][]): Float32Array {
  const out = new Float32Array(points.length * 3);
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    out[i * 3] = p[0] ?? 0;
    out[i * 3 + 1] = p[1] ?? 0;
    out[i * 3 + 2] = p[2] ?? 0;
  }
  return out;
}

function flattenTriIndices(tris: number[][]): Int32Array {
  const out = new Int32Array(tris.length * 3);
  for (let i = 0; i < tris.length; i += 1) {
    const t = tris[i];
    out[i * 3] = t[0];
    out[i * 3 + 1] = t[1];
    out[i * 3 + 2] = t[2];
  }
  return out;
}

/**
 * Deterministic Cloth PhysicalModelIR -> NeDO sequence directory compiler.
 * Generates byte-valid `garment.npz` (including optional `cloth_vertex_ids` / `body_vertex_ids`
 * attachment bindings for grasp tracks), `body.npz` (ground plane + virtual gripper triangles),
 * and `plan.yaml` matching `refs/nedo/nedo/scene.py` and `refs/nedo/infer.py`.
 */
export class NedoClothAdapter implements SolverAdapter {
  public readonly solverId = "nedo" as const;
  public readonly supportedTasks = ["cloth"] as const;

  supports(model: PhysicalModelIR): boolean {
    return model.taskType === "cloth";
  }

  compile(model: PhysicalModelIR, outputDir: string, options: CompileSolverOptions = {}): CompiledSolverBundle {
    if (!this.supports(model)) {
      throw new Error(`NedoClothAdapter only supports taskType="cloth" (got "${model.taskType}")`);
    }

    const irCheck = validatePhysicalModelIR(model);
    if (!irCheck.valid) {
      throw new Error(`Cannot compile invalid PhysicalModelIR ${model.modelId}: ${irCheck.errors.join("; ")}`);
    }

    const mesh = model.geometry.mesh;
    if (!mesh || mesh.restVertices.length < 3 || mesh.triangles.length < 1) {
      throw new Error(`NedoClothAdapter requires inline triangulated cloth geometry (geometry.mesh) on ${model.modelId}`);
    }

    mkdirSync(outputDir, { recursive: true });
    const warnings = [...irCheck.warnings];

    const nVerts = mesh.restVertices.length;
    const nTris = mesh.triangles.length;
    const restFlat = flattenVec3(mesh.restVertices);
    const posFlat = mesh.initialPositions ? flattenVec3(mesh.initialPositions) : new Float32Array(restFlat);
    const velFlat = mesh.initialVelocities ? flattenVec3(mesh.initialVelocities) : new Float32Array(nVerts * 3);
    const compArr = new Int32Array(nVerts);
    if (mesh.componentIds && mesh.componentIds.length === nVerts) {
      for (let i = 0; i < nVerts; i += 1) compArr[i] = mesh.componentIds[i];
    }
    const triFlat = flattenTriIndices(mesh.triangles);

    // Build body.npz: static ground plane (4 vertices, 2 triangles) + 1 small equilateral virtual triangle per grasp track
    const graspTracks = model.boundary.graspTracks ?? [];
    const dt = model.solverDefaults?.dt ?? 1 / 300;
    const groundY = model.boundary.groundHeight ?? 0.0;
    const groundHalf = 2.0;
    const groundVerts: number[][] = [
      [-groundHalf, groundY, -groundHalf],
      [groundHalf, groundY, -groundHalf],
      [groundHalf, groundY, groundHalf],
      [-groundHalf, groundY, groundHalf],
    ];
    const groundTris: number[][] = [
      [0, 2, 1],
      [0, 3, 2],
    ];
    const bodyTris: number[][] = [...groundTris];

    let numFrames = 2;
    if (graspTracks.length > 0) {
      numFrames = Math.max(2, ...graspTracks.map((g) => g.positions.length));
    } else if (model.boundary.timestamps && model.boundary.timestamps.length >= 2) {
      numFrames = model.boundary.timestamps.length;
    }

    const timestamps = new Float32Array(numFrames);
    if (model.boundary.timestamps && model.boundary.timestamps.length === numFrames) {
      for (let t = 0; t < numFrames; t += 1) timestamps[t] = model.boundary.timestamps[t];
    } else {
      const frameDt = 1 / 30;
      for (let t = 0; t < numFrames; t += 1) timestamps[t] = t * frameDt;
    }

    const bodyVertCount = groundVerts.length + graspTracks.length * 3;
    const bodyVerticesFlat = new Float32Array(numFrames * bodyVertCount * 3);

    // Virtual equilateral gripper triangle offsets (radius 5 mm, centroid = exact grasp point)
    const r = 0.005;
    const triOffsets: Array<[number, number, number]> = [
      [r, 0, 0],
      [-0.5 * r, 0, 0.8660254 * r],
      [-0.5 * r, 0, -0.8660254 * r],
    ];

    for (let k = 0; k < graspTracks.length; k += 1) {
      const v0 = groundVerts.length + k * 3;
      bodyTris.push([v0, v0 + 1, v0 + 2]);
    }

    for (let f = 0; f < numFrames; f += 1) {
      const frameOffset = f * bodyVertCount * 3;
      for (let gv = 0; gv < groundVerts.length; gv += 1) {
        bodyVerticesFlat[frameOffset + gv * 3] = groundVerts[gv][0];
        bodyVerticesFlat[frameOffset + gv * 3 + 1] = groundVerts[gv][1];
        bodyVerticesFlat[frameOffset + gv * 3 + 2] = groundVerts[gv][2];
      }
      for (let k = 0; k < graspTracks.length; k += 1) {
        const track = graspTracks[k];
        const pos = track.positions[Math.min(f, track.positions.length - 1)];
        const baseIdx = groundVerts.length + k * 3;
        for (let corner = 0; corner < 3; corner += 1) {
          const off = triOffsets[corner];
          const ptr = frameOffset + (baseIdx + corner) * 3;
          bodyVerticesFlat[ptr] = pos[0] + off[0];
          bodyVerticesFlat[ptr + 1] = pos[1] + off[1];
          bodyVerticesFlat[ptr + 2] = pos[2] + off[2];
        }
      }
    }

    const garmentArrays: Record<string, NpzArraySpec> = {
      rest: { data: restFlat, shape: [nVerts, 3] },
      triangles: { data: triFlat, shape: [nTris, 3] },
      cloth_positions: { data: posFlat, shape: [nVerts, 3] },
      cloth_velocities: { data: velFlat, shape: [nVerts, 3] },
      component_id: { data: compArr, shape: [nVerts] },
    };

    if (graspTracks.length > 0) {
      const K = graspTracks.length;
      const clothVertIds = new Int32Array(K);
      const bodyVertIds = new Int32Array(K * 3);
      const barycentric = new Float32Array(K * 3);
      const localOffset = new Float32Array(K * 3);
      for (let k = 0; k < K; k += 1) {
        clothVertIds[k] = graspTracks[k].clothVertexId;
        const v0 = groundVerts.length + k * 3;
        bodyVertIds[k * 3] = v0;
        bodyVertIds[k * 3 + 1] = v0 + 1;
        bodyVertIds[k * 3 + 2] = v0 + 2;
        barycentric[k * 3] = 1 / 3;
        barycentric[k * 3 + 1] = 1 / 3;
        barycentric[k * 3 + 2] = 1 / 3;
      }
      garmentArrays.cloth_vertex_ids = { data: clothVertIds, shape: [K] };
      garmentArrays.body_vertex_ids = { data: bodyVertIds, shape: [K, 3] };
      garmentArrays.barycentric = { data: barycentric, shape: [K, 3] };
      garmentArrays.local_offset = { data: localOffset, shape: [K, 3] };
    }

    const bodyArrays: Record<string, NpzArraySpec> = {
      vertices: { data: bodyVerticesFlat, shape: [numFrames, bodyVertCount, 3] },
      body_triangles: { data: flattenTriIndices(bodyTris), shape: [bodyTris.length, 3] },
      timestamps: { data: timestamps, shape: [numFrames] },
    };
    if (graspTracks.length > 0) {
      // Exclude virtual gripper triangles from rigid-body contact while preserving them for StitchEnergy attachment_targets.
      bodyArrays.body_triangles_without_hands = {
        data: flattenTriIndices(groundTris),
        shape: [groundTris.length, 3],
      };
    }

    const garmentPath = join(outputDir, "garment.npz");
    const bodyPath = join(outputDir, "body.npz");
    const planPath = join(outputDir, "plan.yaml");

    writeFileSync(garmentPath, writeNpzBuffer(garmentArrays, { compress: false }));
    writeFileSync(bodyPath, writeNpzBuffer(bodyArrays, { compress: false }));

    const baseConfig = options.remoteBaseConfigPath ?? model.solverDefaults?.baseConfig ?? "../../config.yaml";
    const sequenceRef = options.sequenceRelativePath ?? ".";
    const p = model.parameters;
    const iterations = model.solverDefaults?.iterations ?? 20;
    const saveStride = model.solverDefaults?.saveStride ?? 10;
    const checkStride = model.solverDefaults?.checkStride ?? 30;
    const attachmentStiffness =
      graspTracks.length > 0 ? (model.boundary.attachmentStiffness ?? 1000.0) : undefined;

    const yamlLines = [
      `# Compiled deterministically from PhysicalModelIR ${model.modelId}`,
      `base_config: ${baseConfig}`,
      `sequence: ${sequenceRef}`,
      `material:`,
      `  density: ${p.density.value}`,
      `  tri_ke: ${p.tri_ke.value}`,
      `  tri_ka: ${p.tri_ka.value}`,
      `  edge_ke: ${p.edge_ke.value}`,
      ...(p.friction ? [`  friction: ${p.friction.value}`] : []),
      `physics:`,
      `  dt: ${dt}`,
      `solver:`,
      `  iterations: ${iterations}`,
      `save_stride: ${saveStride}`,
      `check_stride: ${checkStride}`,
      ...(attachmentStiffness !== undefined ? [`attachment_stiffness: ${attachmentStiffness}`, `exclude_hand_contact: true`] : []),
      ...(model.solverDefaults?.holdSeconds ? [`hold_seconds: ${model.solverDefaults.holdSeconds}`] : []),
      "",
    ];
    writeFileSync(planPath, yamlLines.join("\n"), "utf8");

    const bundle: CompiledSolverBundle = {
      solver: "nedo",
      modelId: model.modelId,
      outputDir,
      entryConfigPath: planPath,
      files: [
        { name: "garment.npz", path: garmentPath, sizeBytes: statSync(garmentPath).size, kind: "nedo_garment_npz" },
        { name: "body.npz", path: bodyPath, sizeBytes: statSync(bodyPath).size, kind: "nedo_body_npz" },
        { name: "plan.yaml", path: planPath, sizeBytes: statSync(planPath).size, kind: "nedo_yaml" },
      ],
      warnings,
    };

    const check = this.validateCompiled(bundle);
    if (!check.valid) {
      throw new Error(`Compiled NeDO bundle failed verification: ${check.errors.join("; ")}`);
    }
    bundle.warnings.push(...check.warnings);
    return bundle;
  }

  validateCompiled(bundle: CompiledSolverBundle): { valid: boolean; errors: string[]; warnings: string[] } {
    const errors: string[] = [];
    const warnings: string[] = [];

    for (const file of bundle.files) {
      if (!existsSync(file.path)) {
        errors.push(`Missing compiled file: ${file.path}`);
        continue;
      }
      const summary = inspectAsset(file.path);
      if (!summary.valid) {
        errors.push(`${file.name} failed inspectAsset: ${summary.warnings.join("; ")}`);
      }
      if (file.name === "garment.npz" && summary.kind !== "nedo_garment_npz") {
        errors.push(`garment.npz detected as "${summary.kind}" instead of "nedo_garment_npz"`);
      }
      if (file.name === "body.npz" && summary.kind !== "nedo_body_npz") {
        errors.push(`body.npz detected as "${summary.kind}" instead of "nedo_body_npz"`);
      }
      if (file.name === "plan.yaml" && summary.kind !== "nedo_yaml") {
        errors.push(`plan.yaml detected as "${summary.kind}" instead of "nedo_yaml"`);
      }
      warnings.push(...summary.warnings);
    }

    return { valid: errors.length === 0, errors, warnings };
  }
}

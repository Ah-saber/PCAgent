import test from "node:test";
import assert from "node:assert/strict";
import { composeStudioMessage, splitStudioReference } from "./selection-context.ts";
import { formatMedicalCaseSummary, formatMedicalVisitMetrics } from "../medical/types.ts";

test("medical-only chip uses medical header and preserves no-source-search guard", () => {
  const composed = composeStudioMessage("这是什么", [
    {
      id: "med_box_HGG_demo_001_v01_axial_17",
      domain: "medical",
      label: "AX #18 · V1",
      kind: "box_select",
      summary: "0–114 × 29–149 mm",
      contextPrompt: "清单文件 pcagent_workspace/medical/HGG_demo_001/manifest.json",
    },
  ]);

  assert.match(composed, /^这是什么\n【医学影像参考】\n/);
  assert.match(composed, /不要搜索前端或仓库源码/);
  assert.match(composed, /不要修改原始影像或调用 pcagent_edit_scene/);
  assert.match(composed, /pcagent_control_medical_view/);
  assert.doesNotMatch(composed, /target=/);

  const split = splitStudioReference(composed);
  assert.equal(split.text, "这是什么");
  assert.match(split.details, /- AX #18 · V1/);
});

test("read-only non-medical chip still retains no-source-search guard", () => {
  const composed = composeStudioMessage("这是哪次渲染", [
    {
      id: "render_1",
      label: "render_cycles.png",
      kind: "render",
      contextPrompt: "资产文件 pcagent_workspace/runs/r1/render_cycles.png",
    },
  ]);

  assert.match(composed, /\n【3D 视口参考】\n/);
  assert.match(composed, /只读视口参考/);
  assert.match(composed, /不要搜索源码/);
});

test("legacy 3D reference header still splits cleanly and editable physics keeps edit prompt", () => {
  const composed = composeStudioMessage("把颜色改成蓝色", [
    {
      id: "selection_missing_node",
      nodeId: "node_1",
      label: "Cube",
      kind: "object",
      summary: "box",
    },
  ]);

  assert.match(composed, /\n【3D 视口参考】\n/);
  assert.match(composed, /只在用户要求修改时调用 pcagent_edit_scene/);
  assert.match(composed, /不要搜索源码/);

  const split = splitStudioReference(composed);
  assert.equal(split.text, "把颜色改成蓝色");
  assert.match(split.details, /- Cube/);
});

test("mixed editable physics and medical chips protect medical layer as read-only", () => {
  const composed = composeStudioMessage("对比一下", [
    { id: "selection_n1", nodeId: "node_1", label: "Cloth", kind: "object" },
    { id: "med_tcc_HGG", domain: "medical", label: "TCC 曲线", kind: "object" },
  ]);

  assert.match(composed, /\n【3D 视口参考】\n/);
  assert.match(composed, /医学引用为只读，不要对医学图层调用 pcagent_edit_scene/);
  assert.match(composed, /不要搜索源码/);
});

test("slash commands and empty questions are not wrapped", () => {
  const chips = [{ id: "med_1", domain: "medical", label: "V1", kind: "object" }];
  assert.equal(composeStudioMessage("/compact", chips), "/compact");
  assert.equal(composeStudioMessage("   ", chips), "   ");
});

test("medical context formatters include manifest path, solver, metrics, and non-clinical tag", () => {
  const manifest = {
    schemaVersion: "1.0",
    caseId: "HGG_demo_001",
    title: "高级别胶质瘤 (HGG) 纵向数字孪生",
    subtitle: "反应-扩散 3D PDE",
    modality: "MRI (T1-post + ADC)",
    solver: "TumorTwin · ReactionDiffusion3D (RK4)",
    volumeShape: [90, 116, 36],
    spacingMm: [1.5, 1.5, 3],
    calibrationVisits: 5,
    calibrationEndDay: 120,
    defaultVisitIndex: 0,
    license: { spdxOrName: "UT Austin", usageRestriction: "academic-only" },
    disclaimer: "仅限科研",
    visits: [{ visitId: "v01", label: "V1", date: "1996-11-15", day: 0, usedForCalibration: true, roiVolumeCm3: 201.1, measuredTccBillion: 29.951, slices: {}, meshes: [] }],
    events: [],
    parameters: [],
    curves: { calibrationLoss: [], tccUnit: "×10⁹ cells", tccSeries: [] },
  };
  const summary = formatMedicalCaseSummary(manifest);
  assert.match(summary, /pcagent_workspace\/medical\/HGG_demo_001\/manifest\.json/);
  assert.match(summary, /TumorTwin/);
  assert.match(summary, /90×116×36/);
  assert.match(summary, /academic-only/);

  const metrics = formatMedicalVisitMetrics(manifest, manifest.visits[0]);
  assert.match(metrics, /V1（Day 0，1996-11-15，校准期）/);
  assert.match(metrics, /201\.1 cm³/);
  assert.match(metrics, /30\.0 ×10⁹ cells/);
});

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MedicalBundleStore, MedicalBundleStoreError } from "./bundle-store.ts";

function makeTempWorkspace() {
  return mkdtempSync(join(tmpdir(), "pcagent-med-test-"));
}

function writeValidCase(workspace, caseId = "HGG_demo_001", extra = {}) {
  const caseDir = join(workspace, "medical", caseId);
  mkdirSync(join(caseDir, "slices", "base", "axial"), { recursive: true });
  mkdirSync(join(caseDir, "meshes"), { recursive: true });
  writeFileSync(join(caseDir, "slices", "base", "axial", "s_010.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(caseDir, "meshes", "brain_shell.glb"), Buffer.from("glTF\x02\x00\x00\x00"));
  const manifest = {
    schemaVersion: "pcagent.medical_bundle/v1",
    caseId,
    title: "HGG Demo",
    modality: "MRI",
    defaultVisitIndex: 0,
    license: { spdxOrName: "UT Austin Research License", usageRestriction: "academic-only" },
    disclaimer: "Research only.",
    visits: [
      {
        visitId: "v01",
        label: "V1",
        day: 0,
        slices: {
          axial: {
            defaultIndex: 99, // intentionally out of range -> should clamp to 0
            totalVoxels: 36,
            spacingMm: 3,
            items: [
              { index: 10, mm: 30, image: "slices/base/axial/s_010.png" },
              { index: 11, mm: 33, image: "../../escape.png" }, // unsafe -> stripped
            ],
          },
        },
        meshes: [
          {
            id: "brain_shell",
            name: "Brain Shell",
            role: "anatomy",
            url: "meshes/brain_shell.glb",
            color: "#cbd5e1",
            opacity: 0.2,
            visible: true,
          },
        ],
      },
    ],
    parameters: [
      { key: "d", label: "Diffusion", unit: "mm2/d", value: 0.1, priorValue: 0.025, provenance: "optimized" },
      { key: "bad_prov", label: "Unknown", unit: "", value: 1, provenance: "invented" },
    ],
    ...extra,
  };
  writeFileSync(join(caseDir, "manifest.json"), JSON.stringify(manifest), "utf-8");
  return caseDir;
}

test("1. Empty workspace lists no cases and throws 404 on load", () => {
  const ws = makeTempWorkspace();
  try {
    const store = new MedicalBundleStore(ws);
    assert.deepEqual(store.listCases(), []);
    assert.throws(
      () => store.loadCaseManifest("HGG_demo_001"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 404,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("2. Valid bundle lists, clamps indices, degrades optional fields, and normalizes provenance", () => {
  const ws = makeTempWorkspace();
  try {
    writeValidCase(ws, "HGG_demo_001");
    const store = new MedicalBundleStore(ws);

    const list = store.listCases();
    assert.equal(list.length, 1);
    assert.equal(list[0].caseId, "HGG_demo_001");
    assert.equal(list[0].usageRestriction, "academic-only");

    const m = store.loadCaseManifest("HGG_demo_001");
    assert.equal(m.visits[0].slices.axial.items.length, 1); // unsafe slice entry stripped
    assert.equal(m.visits[0].slices.axial.defaultIndex, 0); // clamped
    assert.equal(m.scalarField, undefined);
    assert.deepEqual(m.events, []);
    assert.deepEqual(m.curves.calibrationLoss, []);
    assert.equal(m.parameters[0].provenance, "optimized");
    assert.equal(m.parameters[1].provenance, "prior"); // unknown degraded safely
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("3. Malformed JSON and missing visits return 422 and are skipped during listCases", () => {
  const ws = makeTempWorkspace();
  try {
    writeValidCase(ws, "Good_001");
    const badJsonDir = join(ws, "medical", "BadJson");
    mkdirSync(badJsonDir, { recursive: true });
    writeFileSync(join(badJsonDir, "manifest.json"), "{not-json", "utf-8");

    const noVisitsDir = join(ws, "medical", "NoVisits");
    mkdirSync(noVisitsDir, { recursive: true });
    writeFileSync(join(noVisitsDir, "manifest.json"), JSON.stringify({ caseId: "NoVisits", visits: [] }), "utf-8");

    const store = new MedicalBundleStore(ws);
    assert.deepEqual(store.listCases().map((c) => c.caseId), ["Good_001"]);
    assert.throws(
      () => store.loadCaseManifest("BadJson"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 422,
    );
    assert.throws(
      () => store.loadCaseManifest("NoVisits"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 422,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("4. resolveCaseAsset serves valid PNG/GLB and rejects traversal, absolute paths, and disallowed extensions", () => {
  const ws = makeTempWorkspace();
  try {
    const caseDir = writeValidCase(ws, "HGG_demo_001");
    writeFileSync(join(ws, "secret.png"), Buffer.from([1, 2, 3]));
    writeFileSync(join(caseDir, "notes.txt"), "disallowed");

    const store = new MedicalBundleStore(ws);
    const png = store.resolveCaseAsset("HGG_demo_001", "slices/base/axial/s_010.png");
    assert.equal(png.mimeType, "image/png");
    assert.equal(png.sizeBytes, 4);

    const glb = store.resolveCaseAsset("HGG_demo_001", "meshes/brain_shell.glb");
    assert.equal(glb.mimeType, "model/gltf-binary");

    for (const bad of [
      "../../secret.png",
      "..\\..\\secret.png",
      "/etc/passwd",
      "C:\\Windows\\win.ini",
      "slices/base/axial/s_010.png\0.png",
      "",
    ]) {
      assert.throws(
        () => store.resolveCaseAsset("HGG_demo_001", bad),
        (err) => err instanceof MedicalBundleStoreError && (err.status === 400 || err.status === 403),
        `Expected rejection for ${JSON.stringify(bad)}`,
      );
    }

    assert.throws(
      () => store.resolveCaseAsset("../escape", "a.png"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 400,
    );
    assert.throws(
      () => store.resolveCaseAsset("HGG_demo_001", "notes.txt"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 403,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("5. resolveCaseAsset rejects symlink pointing outside case directory when symlinks are supported", (t) => {
  const ws = makeTempWorkspace();
  try {
    const caseDir = writeValidCase(ws, "HGG_demo_001");
    const outside = join(ws, "outside.png");
    writeFileSync(outside, Buffer.from([1, 2, 3, 4]));
    const linkPath = join(caseDir, "escape_link.png");
    try {
      symlinkSync(outside, linkPath, "file");
    } catch {
      t.skip("Symlink creation requires elevated privileges on this Windows host");
      return;
    }
    const store = new MedicalBundleStore(ws);
    assert.throws(
      () => store.resolveCaseAsset("HGG_demo_001", "escape_link.png"),
      (err) => err instanceof MedicalBundleStoreError && err.status === 403,
    );
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

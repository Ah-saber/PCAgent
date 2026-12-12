import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { inspectDroppedPcagentAssets } = await jiti.import("./chat-drop.ts");

describe("PCAgent chat drag-and-drop asset summary hook", () => {
  it("inspects only .npz, .yaml/.yml, and .pt/.pth paths via /api/pcagent/assets/inspect", async () => {
    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        async json() {
          return {
            summaries: [
              { fileName: "garment.npz", summaryText: "NeDO 布料资产 (garment.npz)：100 顶点", valid: true },
              { fileName: "sphere.yaml", summaryText: "NeDO YAML 程序化场景", valid: true },
            ],
          };
        },
      };
    };

    const res = await inspectDroppedPcagentAssets(
      "C:\\work_project\\PCAgent",
      ["notes.md", "garment.npz", "sphere.yaml", "photo.png"],
      fakeFetch,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/pcagent/assets/inspect");
    assert.deepEqual(calls[0].body.paths, ["garment.npz", "sphere.yaml"]);
    assert.equal(res.length, 2);

    const empty = await inspectDroppedPcagentAssets("C:\\work_project\\PCAgent", ["readme.txt"], fakeFetch);
    assert.equal(empty.length, 0);
    assert.equal(calls.length, 1);
  });
});

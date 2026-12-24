import assert from "node:assert/strict";
import { createProductionAsset } from "../src/core/productionAsset";

const output = new File(["synthetic"], "episode.mp3", { type: "audio/mpeg" });
assert.strictEqual(createProductionAsset(output).file, output);
console.log("alpha-core: OK (original File reuse)");

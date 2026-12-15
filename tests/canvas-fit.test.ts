import assert from "node:assert/strict";
import { test } from "node:test";
import { fitCanvas } from "../src/core/canvas-fit.ts";

test("canvas fit: a box of fractional size gets a canvas that does not overflow it", () => {
  // The waterfall that shook: 417.2 × 475.55, which the browser reports as 417 × 476 (half a pixel too tall).
  const box = { rectWidth: 417.2, rectHeight: 475.55, offsetWidth: 417, offsetHeight: 476, clientWidth: 417, clientHeight: 476 };
  assert.deepEqual(fitCanvas(box), { width: 417, height: 475 });
  // With a 15 px scrollbar gutter the width leaves it out.
  assert.deepEqual(fitCanvas({ ...box, clientWidth: 402 }), { width: 402, height: 475 });
});

test("canvas fit: never larger than the exact inner size, whatever the rounding", () => {
  for (let i = 0; i < 200; i++) {
    const rectWidth = 300 + i * 0.137;
    const rectHeight = 200 + i * 0.291;
    const gutter = i % 2 ? 15 : 0;
    const offsetWidth = Math.round(rectWidth);
    const offsetHeight = Math.round(rectHeight);
    const fit = fitCanvas({ rectWidth, rectHeight, offsetWidth, offsetHeight, clientWidth: offsetWidth - gutter, clientHeight: offsetHeight });
    assert.ok(fit.width <= rectWidth - gutter, `${fit.width} ≤ ${rectWidth - gutter}`);
    assert.ok(fit.height <= rectHeight, `${fit.height} ≤ ${rectHeight}`);
    assert.ok(fit.width > rectWidth - gutter - 1 && fit.height > rectHeight - 1, "at most a pixel smaller");
  }
  // A whole-pixel box keeps its size; a hidden one is 0.
  assert.deepEqual(fitCanvas({ rectWidth: 400, rectHeight: 300, offsetWidth: 400, offsetHeight: 300, clientWidth: 400, clientHeight: 300 }), { width: 400, height: 300 });
  assert.deepEqual(fitCanvas({ rectWidth: 0, rectHeight: 0, offsetWidth: 0, offsetHeight: 0, clientWidth: 0, clientHeight: 0 }), { width: 0, height: 0 });
});

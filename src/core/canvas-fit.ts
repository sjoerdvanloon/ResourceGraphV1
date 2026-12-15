// The size a canvas may take inside a scrolling box. Browsers round `clientWidth`/`clientHeight`, so a canvas sized to
// them can be up to half a pixel larger than the box; that shows a scrollbar, which shrinks the box, which shrinks the
// canvas, which hides the scrollbar again: the view shakes. Pure, so it is tested on Node.

export interface BoxSize {
  /** The box's exact border-box size (`getBoundingClientRect()`), fractional. */
  rectWidth: number;
  rectHeight: number;
  /** `offsetWidth`/`offsetHeight` and `clientWidth`/`clientHeight`: their difference is the borders and scrollbars. */
  offsetWidth: number;
  offsetHeight: number;
  clientWidth: number;
  clientHeight: number;
}

/** The canvas size in CSS pixels: the box's exact inner size rounded down, never more than the rounded client size. */
export function fitCanvas(box: BoxSize): { width: number; height: number } {
  const inner = (rect: number, offset: number, client: number) => Math.max(0, Math.min(client, Math.floor(rect - (offset - client) + 1e-6)));
  return {
    width: inner(box.rectWidth, box.offsetWidth, box.clientWidth),
    height: inner(box.rectHeight, box.offsetHeight, box.clientHeight),
  };
}

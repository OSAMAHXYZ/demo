/**
 * Paints the space behind the dashboards: the planet of the open region, or both planets in a merged view.
 * One still picture, painted once when the page opens in dark mode. Nothing keeps running behind the numbers.
 */
(function () {
  "use strict";
  const S = window.SpaceScene;
  const Auth = window.ReportSheetAuth;
  if (!S || !Auth) return;

  function regions() {
    const id = Auth.effectiveRegion();
    const parts = Auth.mixParts(id);
    return (parts.length ? parts : [id]).map((region) => ({ id: region, city: Auth.regionInfo(region).city }));
  }

  /** Bodies and camera for a full-screen view with the planet on the right. */
  function shot(kind) {
    const list = regions();
    const tall = innerWidth < innerHeight;
    if (list.length === 1) {
      const body = Object.assign({ x: 0, y: 0, z: 0, r: 1.2 }, list[0]);
      return kind === "backdrop"
        ? { bodies: [body], camera: { x: 0, y: 0, z: 2.35, sx: tall ? 0.3 : 0.62, sy: -0.92 } }
        : { bodies: [body], camera: { x: 0, y: 0, z: 3.9, sx: tall ? 0.2 : 0.5, sy: tall ? 0.5 : 0 } };
    }
    if (list.length > 2) {
      // Three or more: a loose ring, the first one in front.
      const n = Math.min(list.length, 7);
      const bodies = list.slice(0, n).map((row, i) => {
        const t = (i / n) * Math.PI * 2 + 0.5;
        return Object.assign({ x: Math.cos(t) * 1.75, y: Math.sin(t) * 0.95, z: i ? -0.9 : 0.4, r: i ? 0.62 : 0.85 }, row);
      });
      return kind === "backdrop"
        ? { bodies, camera: { x: 0, y: 0, z: 4.4, sx: tall ? 0.2 : 0.5, sy: -0.5 } }
        : { bodies, camera: { x: 0, y: 0, z: 6.6, sx: tall ? 0 : 0.5, sy: tall ? 0.5 : 0.1 } };
    }
    const a = Object.assign({ x: -1.25, y: 0.42, z: -1.1, r: 1.05 }, list[1]);
    const b = Object.assign({ x: 0.75, y: -0.3, z: 0.4, r: 1.25 }, list[0]);
    return kind === "backdrop"
      ? { bodies: [a, b], camera: { x: 0, y: 0, z: 3.7, sx: tall ? 0.2 : 0.52, sy: -0.62 } }
      : { bodies: [a, b], camera: { x: 0, y: 0, z: 6.2, sx: tall ? 0 : 0.56, sy: tall ? 0.5 : 0.1 } };
  }

  let painted = false;
  function paint() {
    if (painted || !document.body.classList.contains("theme-dark")) return;
    painted = true;
    const canvas = document.createElement("canvas");
    const conf = Object.assign({ width: innerWidth, height: innerHeight, fx: { dim: 0.55 } }, shot("backdrop"));
    if (!S.still(canvas, conf)) return;
    canvas.toBlob((blob) => {
      if (blob) document.documentElement.style.setProperty("--space-bg", `url("${URL.createObjectURL(blob)}")`);
    }, "image/jpeg", 0.9);
  }

  /** The region chip carries a small version of its planet. */
  function dot() {
    const list = regions();
    const ball = (r) => {
      const w = S.worldFor(r.id, r.city);
      return `radial-gradient(circle at 32% 28%, ${w.colors[2]}, ${w.colors[1]} 48%, ${w.colors[0]} 82%)`;
    };
    document.documentElement.style.setProperty("--planet-a", ball(list[0]));
    document.documentElement.style.setProperty("--planet-b", ball(list[1] || list[0]));
  }

  window.SpaceBackdrop = { shot };
  dot();
  // The picture is drawn when the page has a free moment, so the numbers come first.
  if (window.requestIdleCallback) requestIdleCallback(paint, { timeout: 5000 }); else setTimeout(paint, 1200);
  new MutationObserver(paint).observe(document.body, { attributes: true, attributeFilter: ["class"] });
})();

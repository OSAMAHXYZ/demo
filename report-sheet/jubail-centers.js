/** Jubail / EAST showroom centers used by Daily Tracker · Jubail. */
(function (global) {
  const CENTERS = [
    "Khafji Center",
    "Jubail Center",
    "Jubail 3",
    "Hafr Albatin",
  ];
  global.JubailCenters = { CENTERS };
  if (global.RO_CONFIG && !global.RO_CONFIG.centers) global.RO_CONFIG.centers = CENTERS.slice();
})(typeof window !== "undefined" ? window : globalThis);

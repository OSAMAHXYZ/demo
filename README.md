# Toyota Programs Hub

Report Sheet, Reserved Orders, BO Hub, and Detailed Calculator.

## Pages

| URL | Description |
|-----|-------------|
| [`index.html`](index.html) | Hub for Report Sheet, Reserved Orders, and BO Hub |
| [`report-sheet/`](report-sheet/) | Live sales report |
| [`report-sheet/admin.html`](report-sheet/admin.html) | Admin Push |
| [`reserved-orders.html`](reserved-orders.html) | Reserved Orders (Jeddah) |
| [`reserved-orders-admin.html`](reserved-orders-admin.html) | Reserved Orders admin |
| [`bo-hub/bo-order-lookup.html`](bo-hub/bo-order-lookup.html) | BO order lookup |
| [`bo-hub/bo-data-admin.html`](bo-hub/bo-data-admin.html) | BO data admin |
| [`detailed-calculations.html`](detailed-calculations.html) | Detailed lease calculator |

Report Sheet opens on a space scene where each region is a planet. Click a planet to see its numbers and open its
dashboard, or merge two regions into one read-only dashboard.

| File | What it does |
|------|--------------|
| `region-mix.js` | Joins two regions (rows, targets, plans, daily RTL). Test: `node tests/region-mix.test.js` |
| `report-sheet/space-scene.js` | Draws the planets |
| `report-sheet/space-backdrop.js`, `space-theme.css` | Space look behind the dashboards (dark mode) |

Jubail and added regions have their own reserved-order pages. Jubail also has its own BO lookup pages.

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000

Data persists in `report-sheet-data/` (or `PERSISTENT_DATA_DIR` on Railway).

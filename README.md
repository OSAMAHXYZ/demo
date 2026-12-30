# Toyota Programs Hub

Report Sheet, Reserved Orders, BO Hub, and Detailed Calculator.

## Pages

| URL | Description |
|-----|-------------|
| [`index.html`](index.html) | Hub for Report Sheet, Reserved Orders, and BO Hub |
| [`report-sheet/`](report-sheet/) | Live sales report |
| [`report-sheet/admin.html`](report-sheet/admin.html) | Admin Push |
| [`report-sheet/control.html`](report-sheet/control.html) | Khayri's control room: summary of all regions, car matching, users, planets and merging, AI assistant |
| [`report-sheet/boards.html`](report-sheet/boards.html) | Dashboards added in the control room |
| [`reserved-orders.html`](reserved-orders.html) | Reserved Orders (Jeddah) |
| [`reserved-orders-admin.html`](reserved-orders-admin.html) | Reserved Orders admin |
| [`bo-hub/bo-order-lookup.html`](bo-hub/bo-order-lookup.html) | BO order lookup |
| [`bo-hub/bo-data-admin.html`](bo-hub/bo-data-admin.html) | BO data admin |
| [`detailed-calculations.html`](detailed-calculations.html) | Detailed lease calculator |

Report Sheet opens on a space scene where each region is a planet. Click a planet to see its numbers and open its
dashboard, or merge regions into one read-only dashboard with a Region filter.

| File | What it does |
|------|--------------|
| `region-mix.js` | Joins 2 to 12 regions (rows, targets, plans, daily RTL). Test: `node tests/region-mix.test.js` |
| `region-data.js` | Reads the pushed files on the server: combined Excel file, numbers for the AI and the added dashboards |
| `region-control.js` | Control room API: merge, separate, users, car matching, added dashboards, AI |
| `car-match.js` | Matches the back orders of all regions, oldest first, with the cars of the RTL files. Test: `node tests/car-match.test.js` |
| `report-sheet/control-views.js` | Summary, Car matching and Users in the control room |
| `report-sheet/assistant.js` | The AI assistant beside every page (only for Khayri) |
| `report-sheet/region-filter.js` | Region filter inside the merged dashboards |
| `report-sheet/space-scene.js` | Draws the planets |
| `report-sheet/space-backdrop.js`, `space-theme.css` | Space look behind the dashboards (dark mode) |

Jubail and added regions have their own reserved-order pages. Jubail also has its own BO lookup pages.

## Control room settings

Set these as environment variables, or in a `.env` file beside `server.js` (never commit it).

| Name | What it does |
|------|--------------|
| `ANTHROPIC_API_KEY` | Connects the AI for good. On Railway always set it here: a key pasted in the page is lost at the next deploy when there is no volume. |
| `CONTROL_PASSWORD` | Khayri's password, on the sign-in page and in the control room. Default: the built-in one. Set it before the site is public. |
| `AI_MODEL`, `AI_DAILY_LIMIT` | Optional. Default: `claude-sonnet-5-6`, 300 calls a day. |

## Run locally

```bash
npm install
npm start
```

Open http://localhost:3000

Data persists in `report-sheet-data/` (or `PERSISTENT_DATA_DIR` on Railway).

---
name: design
description: UI/UX layout architecture, filter-state synchronization and component specifications mapped directly to the House Hunt page parameter contracts.
---

# Design skill

## Page map

| Surface | Route | Primary data | State that belongs in the URL |
| --- | --- | --- | --- |
| Dashboard | `/` | houses + scores | `lang` |
| Houses index | `/houses` | houses + progress | `lang`, canonical filters |
| House detail | `/houses/:id` | house, answers, images | `lang` |
| Quiz landing | `/quiz` | house list | `lang` |
| Quiz overview | `/quiz/:houseId` | group progress | `lang` |
| Quiz group | `/quiz/:houseId/:groupId` | questions/answers | `lang` |
| Quiz results | `/quiz/:houseId/results` | scores | `lang` |
| Property finder | `/property-finder` | scraped properties, reports, cities | `lang` |
| Property detail | `/property-finder/property/:id` | property, city info | `lang` |
| Property report | `/property-finder/report/:id` | report, properties, city | `lang` |
| Energy calculator | `/calculators/energy` | saved calcs, templates | `lang` |
| Heating calculator | `/calculators/heating` | saved calcs, templates | `lang` |
| AI analysis | `/ai?house=<id>` | house id | `lang`, `house` |
| Export | `/export` | house scores | `lang` |
| Admin | `/admin` | settings, houses | `lang` |
| Legal | `/legal/terms|privacy|cookies` | policy text | `lang` |

Reserved but **not implemented**: map view, saved alerts/filters, analytics
dashboard. Do not add UI that implies they exist. When implemented, reuse the
canonical filter contract below so navigation, SQL and MCP reporting stay aligned.

## Canonical filter state (listings index + future map/analytics)

```
q          string   free text, trimmed, max 120
city       string   exact city name, max 120
minPrice   integer  HUF >= 0
maxPrice   integer  HUF >= minPrice
minSize    number   m² >= 0
maxSize    number   m² >= minSize
rooms      integer  0..20
type       enum     any|house|apartment|plot|commercial
source     enum     any|manual|scraped
sort       enum     newest|price_asc|price_desc|score_desc|updated_desc
page       integer  >= 1 (default 1)
pageSize   integer  1..100 (default 24)
view       enum     list|map (default list; map is planned)
```

Serialisation rules:

- Omit empty/default values from the URL; the server applies the defaults.
- Keep the URL shareable: filters are the source of truth, not component state.
- On language switch, preserve every other query parameter.
- On pagination, reset to page 1 when a filter changes.
- The map view and list view must read the exact same query object.

## Component specifications

### Houses index

- Header: title, count, language switch.
- Filter bar: text search, city, price range, size range, rooms, type, sort.
- Cards: thumbnail, name, address, asking price, score ring, progress bar,
  inspection CTA.
- Empty state: "No houses added yet" + add CTA.
- The filter bar writes to the URL with `history.replaceState`; the server render
  and client fetch read the same keys.

### Property detail

- Gallery with keyboard navigation and alt text.
- Key facts grid: price, size, rooms, type, location, listing source.
- Pre-inspection analysis panel (AI) with loading/error states.
- Actions: add to houses, analyse, delete (confirm dialog).

### Property report

- Title, generated timestamp (ISO UTC displayed local), city overview cards.
- Comparison table: price, size, rooms, score.
- PDF download uses the same report id.
- Error states: 404 -> redirect with a toast.

### Analytics (planned)

- KPI cards: listings, average price, median price, inspection completion.
- Charts: price distribution, score by group, city comparison.
- Every chart must state its filter scope and link back to the filtered index.

## Accessibility and responsiveness

- Mobile-first; 44px minimum touch targets.
- Visible focus rings, skip link, labelled icon buttons.
- Dialogs use `role="dialog"`, `aria-modal`, Escape dismissal and focus return.
- Score colours are never the only signal; pair with text labels.
- Respect `prefers-reduced-motion`.

## Handoff

Every component spec lists: route, required params, data fields, empty/loading/
error states, and the SQL/MCP query it depends on. If a field is not in
`REPORT_CONTRACT.md`, it must be added to the contract first.

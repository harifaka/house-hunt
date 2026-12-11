# House Hunt Report & Parameter Contract

- **Version:** 1.0.0
- **Status:** authoritative for every implemented route; planned surfaces are marked
- **Machine companion:** [`report-contract.schema.json`](./report-contract.schema.json)
- **Verifier:** `npm run contract:verify` (`scripts/verify-report-contract.mjs`)
- **Owner:** Angelit (plain `deepseek/deepseek-v4.1-flash`)
- **Last inspected:** 2026-12-10

This contract is derived from the full House Hunt codebase (`app.js`,
`src/routes/*.js`, `src/database.js`, `src/database-pg.js`, `views/*.ejs`). A
route that is not listed here is a contract violation. A parameter that is read by
the server but not listed here is a contract violation. The verifier fails the
build in both cases.

---

## 1. Global conventions

| Topic | Rule |
| --- | --- |
| Base URL | `https://tizedes.com` (apex) and `https://house-hunt.tizedes.com` |
| Language | `?lang=hu` or `?lang=en`; invalid values are ignored; the choice persists in `req.session.lang`; default `hu` |
| Timestamps | ISO-8601 UTC with `Z` suffix in JSON payloads; PostgreSQL stores `TIMESTAMPTZ` |
| Money | Hungarian forint (HUF), numeric, nullable when unknown; no currency suffix in JSON |
| IDs | UUID v4 strings for houses, images, reports, calculations, properties; `answers.id` is an integer |
| Content types | HTML pages, `application/json`, `text/csv; charset=utf-8`, `application/pdf` |
| Auth | No application-level login in the current codebase; access control is the Zephyr edge (Cloudflare/Traefik). Do not invent tokens. |
| Cookies | `cookie_consent=accepted` (1 year, httpOnly, SameSite=Lax); session cookie `connect.sid` |
| Error envelope | `{ "error": string, "code"?: string, "details"?: object }` for JSON routes; HTML error page for page routes |
| Unknown routes | `404` HTML page (`views/error.ejs`) |
| Unhandled errors | `500` HTML page; JSON routes usually return `{ error }` with 4xx/5xx |

### 1.1 Global query parameter

| Name | In | Type | Required | Default | Validation | Serialization |
| --- | --- | --- | --- | --- | --- | --- |
| `lang` | query | string | no | `hu` | `hu` or `en` | lowercase two-letter code; session-backed |

### 1.2 Route inventory (implemented: 85)

Legend: **P** = path parameter, **Q** = query parameter, **B** = body field.
All page routes render EJS and are `GET` unless stated.

#### Core / health

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/healthz` | — | `Health` JSON: `status` (`ok`/`starting`/`error`), `database`, `storage` |
| GET | `/infra/health` | — | `InfraHealth` JSON: `status`, `service`, `owner`, `checkedAt`, `components.{app,database,angelit,zephyr,edge}` |

#### Dashboard, houses, guide

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/` | Q `lang` | Dashboard HTML: houses, `avgScore`, `completedCount`, groups |
| GET | `/houses` | Q `lang`; canonical filters reserved (see §3) | Houses index HTML |
| POST | `/houses` | B `name` (required), `address`, `asking_price`, `notes`, `description`, `source` | `302 /houses/:id` |
| GET | `/houses/:id` | P `id`; Q `lang` | House detail HTML; missing house → `302 /houses` |
| POST | `/houses/:id` | P `id`; same B as create | `302 /houses/:id` |
| POST | `/houses/:id/delete` | P `id` | `302 /houses` |
| POST | `/houses/:id/upload-image` | P `id`; multipart `images` (up to 20, 50 MB total) or `image`, `caption` | `200 { success, count, images, id, filename, url, provider }`; `400` no file; `413` total >50 MB; `404` no house |
| POST | `/houses/:id/images/:imageId/caption` | P `id`, `imageId`; B `caption` | `200 { success, caption }`; `404` image not in house |
| POST | `/houses/:id/delete-image/:imageId` | P `id`, `imageId` | `302 /houses/:id` |
| GET | `/api/houses/:id/images` | P `id` | `array<HouseImage>` with `url` |
| GET | `/images/:id` | P `id` | Raw image/document bytes (`Content-Type`, immutable cache); `404` JSON when missing |
| GET | `/guide` | Q `lang` | Guide HTML |

#### Inspection quiz

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/quiz` | Q `lang` | House selection HTML |
| GET | `/quiz/:houseId` | P `houseId`; Q `lang` | Group overview HTML; missing → `302 /houses` |
| GET | `/quiz/:houseId/results` | P `houseId`; Q `lang` | Results HTML; missing → `302 /houses` |
| GET | `/quiz/:houseId/:groupId` | P `houseId`, `groupId`; Q `lang` | Group form HTML; bad group → `302 /quiz/:houseId` |
| POST | `/quiz/:houseId/answer` | P `houseId`; B `questionId` (required), `optionId` (string or array), `notes` | `200 { success: true }`; `400` missing question; `404` no house |
| POST | `/quiz/:houseId/upload/:questionId` | P `houseId`, `questionId`; multipart `image` | `200 { success, filename, url, provider }` |
| POST | `/quiz/:houseId/attach-image/:questionId` | P `houseId`, `questionId`; B `filename` (required) | `200 { success, filename }`; `404` image not in house |
| POST | `/quiz/:houseId/:groupId` | P `houseId`, `groupId`; B `option_<questionId>`, `notes_<questionId>`, `action` (`save`/`next`), `nextGroup` | `302 /quiz/:houseId` or `/quiz/:houseId/:nextGroup` |

Route ordering note: static segments (`/answer`, `/upload`, `/attach-image`,
`/results`) are registered before `/:groupId`, so they win.

#### Admin, settings, export

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/admin` | Q `lang` | Settings HTML |
| POST | `/admin/settings` | B `language`, `app_title` | `302 /admin` |
| GET | `/admin/ai` | Q `lang` | AI settings HTML |
| POST | `/admin/ai` | B `ai_provider`, `ai_endpoint`, `ai_model`, `ai_api_key` | `302 /admin` |
| GET | `/admin/export` | Q `lang` | Export HTML |
| GET | `/admin/ai-analysis` | Q `lang`, `house` (UUID, optional) | AI analysis HTML with `selectedHouse` |
| GET | `/export` | Q `lang` | Alias of `/admin/export` |
| GET | `/ai` | Q `lang`, `house` | Alias of `/admin/ai-analysis` |

#### JSON exports and AI API (`/api`)

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/api/export/:houseId/json` | P `houseId`; Q `lang` | `HouseExport`; `404 { error }` |
| GET | `/api/export/:houseId/csv` | P `houseId`; Q `lang` | CSV (BOM, CRLF) |
| GET | `/api/export/:houseId/pdf` | P `houseId`; Q `lang` | PDF; rate limited 20/min |
| GET | `/api/export/energy/:calcId/pdf` | P `calcId`; Q `lang` | PDF; `404` calculation missing; `500` invalid stored JSON |
| GET | `/api/ai/config` | — | `AIConfig` (settings keys `ai_*`) |
| POST | `/api/ai/config` | B `provider`, `endpoint`, `model`, `apiKey` | `200 { success: true }` |
| POST | `/api/ai/analyze/:houseId` | P `houseId`; Q `lang` | `200 AIJobStarted`; `400` AI not configured; `404` no house |
| GET | `/api/ai/reports/:houseId` | P `houseId` | `array<AIReportSummary>` |
| GET | `/api/ai/report/:reportId` | P `reportId` | `AIReport` with parsed `sections`; `404` |
| POST | `/api/ai/analyze-image` | B `imagePath` (required), `answerId` | `ImageAnalysis`; `400` missing path/AI; `500` analysis failed; rate limited |
| PUT | `/api/answers/:answerId/description` | P `answerId`; B `description` | `200 { success: true }`; `404` |
| POST | `/api/houses/:id/analyze-vision` | P `id`; Q `lang` | `202 VisionJobStarted` (`running` + imageCount + questionCount); preflight errors `HOUSE_NOT_FOUND`, `NO_IMAGES`, `IMAGES_NOT_PUBLIC`, `AI_NOT_CONFIGURED`; rate limited |
| GET | `/api/houses/:id/vision-status` | P `id` | `VisionStatus` (`idle/running/completed/failed`, analysis, summary, answerCount, error, code) |
| GET | `/api/houses` | Q `lang` | `array<House>` with scores |
| GET | `/api/houses/:id` | P `id`; Q `lang` | `HouseReport`; `404` |

#### Calculators

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/calculators/energy` | Q `lang` | Energy calculator HTML |
| POST | `/calculators/energy/save` | B `id`, `name` (required), `houseId`, `parameters` (required), `results` (required) | `SaveResult`; `400` missing/invalid |
| GET | `/calculators/energy/load/:id` | P `id` | `EnergyCalculation`; `404` |
| POST | `/calculators/energy/delete/:id` | P `id` | `200 { success: true }` |
| GET | `/calculators/energy/list` | — | `array<CalculationSummary>` with `house_name` |
| POST | `/calculators/energy/copy/:id` | P `id`; B `name`, `houseId` | `CopyResult`; `404` |
| GET | `/calculators/energy/items` | — | `array<EnergyItemTemplate>` |
| POST | `/calculators/energy/items` | B `name` (required), `wattage` (required), `name_hu`, `duty_cycle`, `daily_hours`, `category` | `CreateResult`; `400` |
| POST | `/calculators/energy/items/:id/delete` | P `id` | `200 { success: true }`; `400` default item; `404` |
| POST | `/calculators/energy/ai-analysis` | B `parameters` (required), `results` (required), `lang`, `calculationId` | `AIAnalysis`; `400` not configured/missing |
| GET | `/calculators/heating` | Q `lang` | Heating calculator HTML |
| POST | `/calculators/heating/save` | B `id`, `name` (required), `houseId`, `parameters` (required), `results` (required) | `SaveResult` |
| GET | `/calculators/heating/load/:id` | P `id` | `HeatingCalculation`; `404` |
| POST | `/calculators/heating/delete/:id` | P `id` | `200 { success: true }` |
| GET | `/calculators/heating/list` | — | `array<CalculationSummary>` |
| GET | `/calculators/templates` | — | `array<WindowDoorTemplate>` |
| POST | `/calculators/templates` | B `name` (required), `width` (required), `height` (required), `type`, `u_value` | `CreateResult`; `400` |
| POST | `/calculators/templates/:id/delete` | P `id` | `200 { success: true }`; `400` standard; `404` |

#### Property finder / listings / reports

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/property-finder` | Q `lang`; canonical filters reserved (see §3) | Listings index HTML: properties, reports, cities |
| GET | `/property-finder/property/:id` | P `id`; Q `lang` | Property detail HTML; missing → `302 /property-finder` |
| GET | `/property-finder/property/:id/add-to-houses` | P `id` | `302 /houses/:houseId` (idempotent import) |
| POST | `/property-finder/property/:id/add-to-houses` | P `id` | `302 /houses/:houseId` |
| GET | `/property-finder/report/:id` | P `id`; Q `lang` | Report HTML; missing → `302 /property-finder` |
| POST | `/property-finder/scrape` | B `url` (required, ingatlan.com) | `ScrapeResult`; `400` invalid/non-ingatlan URL; `500` scrape failure |
| POST | `/property-finder/scrape-html` | multipart `html` (required), B `url` (optional ingatlan.com) | `ScrapeResult`; `413` >12 MB; `400` |
| POST | `/property-finder/scrape-demo` | B `url` | `ScrapeResult` with `demo: true` |
| POST | `/property-finder/search-city` | B `city` (required), `maxPages` (default 1) | `CitySearchResult`; `400`/`500` |
| POST | `/property-finder/city-info-search` | B `city` (required) | `CityInfoSearchResult`; `400`/`502` |
| POST | `/property-finder/search-city-demo` | B `city` (required) | `CitySearchResult` with `demo: true` |
| POST | `/property-finder/city-info` | B `city_name` (required), `population`, `gdp_info`, `security_info`, `infrastructure`, `current_mayor`, `previous_mayor`, `general_info` | `200 { success: true }`; `400` |
| POST | `/property-finder/analyze/:id` | P `id`; Q `lang` | `PropertyAnalysis`; `404` |
| POST | `/property-finder/report` | B `propertyIds` (non-empty array, required), `title`, `city` | `ReportCreateResult`; `400` |
| GET | `/property-finder/report/:id/pdf` | P `id`; Q `lang` | PDF; `404` |
| POST | `/property-finder/property/:id/refresh-images` | P `id` | `ImageRefreshResult` with stored/failed counts |
| POST | `/property-finder/property/:id/delete` | P `id` | `302 /property-finder` |
| POST | `/property-finder/report/:id/delete` | P `id` | `302 /property-finder` |

#### Legal

| Method | Path | Params | Response |
| --- | --- | --- | --- |
| GET | `/legal/terms` | Q `lang` | Terms HTML |
| GET | `/legal/privacy` | Q `lang` | Privacy HTML |
| GET | `/legal/cookies` | Q `lang` | Cookie policy HTML |
| POST | `/legal/cookie-consent` | B `redirect` (optional; falls back to Referer or `/`) | `302 <redirect>` and `cookie_consent=accepted` |

### 1.3 Planned surfaces (not implemented)

These are contract reservations. The verifier ignores them for route existence,
but they must stay in the schema so frontend, SQL and MCP work share names.

| Method | Path | Status | Notes |
| --- | --- | --- | --- |
| GET | `/alerts` | planned | Saved alerts/filters. Reuses §3 filter state. |
| GET | `/analytics` | planned | Analytics/report dashboard. Query `city`, `from`, `to` (ISO-8601). |

Also reserved: `view=map` on `/houses` and `/property-finder` (same filter state,
map rendering). There is **no map view** in the current codebase; do not claim one.

---

## 2. Report request/response payloads

The machine schema defines these in `$defs`. Field names below are normative.

### 2.1 `HouseReport` (GET `/api/houses/:id`, MCP `report.house`)

```json
{
  "generatedAt": "2026-12-10T12:00:00Z",
  "house": { "id": "uuid", "name": "string", "asking_price": 45000000, "...": "..." },
  "overallScore": 72,
  "groupScores": { "structure": { "score": 70, "answered": 10, "total": 10 } },
  "totalQuestions": 30,
  "groups": [
    { "id": "structure", "name": "Szerkezet", "score": 70, "answered": 10, "total": 10, "questions": [] }
  ]
}
```

### 2.2 `ListingReport` (future listings/MCP `report.listings`)

Request:

```json
{
  "filters": { "city": "Budapest", "minPrice": 20000000, "sort": "price_asc", "view": "list" },
  "pagination": { "page": 1, "pageSize": 24 }
}
```

Response:

```json
{
  "generatedAt": "2026-12-10T12:00:00Z",
  "filters": { "city": "Budapest", "minPrice": 20000000, "sort": "price_asc", "view": "list" },
  "pagination": { "page": 1, "pageSize": 24, "total": 1, "totalPages": 1 },
  "items": [ { "id": "uuid", "name": "string", "overallScore": 72, "progress": 100 } ],
  "metrics": { "avgScore": 72, "completed": 1, "total": 1 }
}
```

### 2.3 `MarketReport` (future analytics/MCP `report.market`)

```json
{
  "generatedAt": "2026-12-10T12:00:00Z",
  "city": "Budapest",
  "stats": { "avg": 42000000, "median": 41000000, "min": 25000000, "max": 60000000, "count": 12 },
  "cityInfo": {},
  "listings": []
}
```

### 2.4 `HouseExport` (GET `/api/export/:houseId/json`)

```json
{
  "exportDate": "2026-12-10T12:00:00Z",
  "language": "hu",
  "house": { "name": "string", "address": "string|null", "askingPrice": 45000000, "notes": "string|null", "createdAt": "ISO" },
  "overallScore": 72,
  "groups": [ { "name": "string", "score": 70, "answered": 10, "total": 10, "questions": [] } ]
}
```

### 2.5 Error codes

| Code | HTTP | Meaning |
| --- | --- | --- |
| `HOUSE_NOT_FOUND` | 404 | Vision/analysis requested for a missing house |
| `NO_IMAGES` | 400 | Vision analysis without gallery photos |
| `IMAGES_NOT_PUBLIC` | 400 | R2 public domain missing; vision cannot fetch photos |
| `AI_VISION_FAILED` | 500 | Upstream vision failure |
| `error` (plain) | 400/404/500/502/503 | Generic JSON error envelope |
| `status` in `/healthz` | 503 | Database not ready (`starting`/`error`) |
| `status` in `/infra/health` | 503 | A critical component is unhealthy (`degraded`) |

### 2.6 Infra health payload

```json
{
  "status": "ok",
  "service": "house-hunt",
  "owner": "zephyr",
  "checkedAt": "2026-12-10T12:00:00Z",
  "components": {
    "app": { "status": "ok", "version": "1.0.0", "commit": null, "uptimeSeconds": 120 },
    "database": { "status": "ok", "engine": "postgres", "host": "house-hunt-db" },
    "angelit": { "status": "ok", "url": "http://angelit-mcp:8787/health", "version": "1.1.0" },
    "zephyr": { "status": "ok", "url": "https://zephyr.tizedes.com/healthz", "httpStatus": 200 },
    "edge": { "status": "configured", "url": "https://tizedes.com", "zone": "tizedes.com" }
  }
}
```

`database` and `angelit` (when `ANGELIT_HEALTH_URL` is set) are critical. `zephyr`
is informational unless `ZEPHYR_CRITICAL=true`.

### 2.7 Image/document storage fallback

`storeImage` prefers R2, then `IMGBB_API_KEY`, then the `image_blobs` table. The
database fallback returns `{ provider: "database", url: "/images/<uuid>" }`; the
bytes are served by `GET /images/:id` with the stored `Content-Type` and
immutable cache headers. Delete removes the `image_blobs` row.

### 2.8 Image ingestion for saved listings

`scrape`, `scrape-html` and `POST /property-finder/property/:id/refresh-images`
extract every image candidate from `img`/`source` attributes, `srcset`,
`data-*` lazy attributes, CSS `url(...)`, Open Graph/Twitter/JSON-LD and inline
script JSON. Candidates are resolved against the listing base URL, deduplicated,
and downloaded with browser-like headers. Stored images use `/images/<id>`;
failures keep the source URL and are recorded in
`scraped_data.imageSources[]` (`{ source, ok, url?, provider?, error? }`).

---

## 3. Canonical filter state (listings, future map, analytics, MCP)

The current `/houses` and `/property-finder` pages render all rows without
filters. The following parameter names are the **only** allowed names when
filtering is implemented. Frontend navigation, SQL and MCP reporting must use
exactly these keys.

| Name | Type | Required | Default | Validation | Serialization |
| --- | --- | --- | --- | --- | --- |
| `q` | string | no | — | trimmed, ≤120 chars | plain text, URL-encoded |
| `city` | string | no | — | exact city name, ≤120 chars | plain text |
| `minPrice` | integer | no | — | ≥0 HUF | decimal integer |
| `maxPrice` | integer | no | — | ≥`minPrice` | decimal integer |
| `minSize` | number | no | — | ≥0 m² | decimal with `.` |
| `maxSize` | number | no | — | ≥`minSize` | decimal with `.` |
| `rooms` | integer | no | — | 0–20 | decimal integer |
| `type` | enum | no | `any` | `any|house|apartment|plot|commercial` | lowercase |
| `source` | enum | no | `any` | `any|manual|scraped` | lowercase |
| `sort` | enum | no | `newest` | `newest|price_asc|price_desc|score_desc|updated_desc` | lowercase |
| `page` | integer | no | `1` | ≥1 | decimal integer |
| `pageSize` | integer | no | `24` | 1–100 | decimal integer |
| `view` | enum | no | `list` | `list|map` (`map` planned) | lowercase |

Rules:

- Empty/default filters are omitted from the URL.
- Changing a filter resets `page` to 1.
- Language switching preserves all other parameters.
- The map view and list view must read the same query object.
- SQL must use parameterised queries; never interpolate filter values.

---

## 4. MCP reporting parity

Zephyr and `angelit-mcp` report through the same filter/payload contract.

| MCP tool | Request | Response | Status |
| --- | --- | --- | --- |
| `zephyr.deploy_github_repo` | `githubRepo`, `branch`, `serviceName`, `deploymentTarget`, `remoteWorkerId`, `subdomain`, `cloudflareZone`, `healthPath`, `extraDockerNetworks`, `envVars` | deployment id + status | live |
| `zephyr.get_deploy_status` | `deploymentId?` | job list/status | live |
| `angelit.write_state` | `key`, `value` | `{ ok, key, updatedAt }` | live |
| `angelit.read_state` | `key` | `{ key, found, value, updatedAt }` | live |
| `angelit.upsert_task` | `id`, `title`, `status`, `target` | task row | live |
| `angelit.list_tasks` | `status?` | task array | live |
| `report.house` | `houseId`, `lang` | `HouseReport` | planned |
| `report.listings` | `FilterState`, `Pagination` | `ListingReport` | planned |
| `report.market` | `city`, `from?`, `to?` | `MarketReport` | planned |

**Parity rule:** a new UI filter or report column is added to this document and
`report-contract.schema.json` first, then to SQL, then to the MCP tool. The
verifier fails if a backend query parameter is undocumented.

---

## 5. Validation and status codes by surface

| Surface | Success | Common failures |
| --- | --- | --- |
| Page routes | `200` HTML | `302` redirect for missing/foreign IDs; `404` HTML; `500` HTML |
| JSON reads | `200` JSON | `404 { error }` |
| JSON writes | `200 { success: true, ... }` | `400` validation, `404` missing, `500` upstream |
| Uploads | `200 { success, filename, url }` | `400` no file/invalid type, `413` too large, `500` R2 failure |
| PDF/CSV exports | `200` binary | `404`, `500` |
| Auth-gated AI | `200` | `400` AI not configured, `429` rate limit, `502` upstream |

Rate limits: 20 requests/minute/IP on `expensiveApiLimiter` routes (inspection
PDF, energy PDF, image analysis, vision analysis, AI config writes are not
limited).

---

## 6. Data model invariants

- `houses.id` is a UUID; `houses.source` ∈ `manual|scraped`.
- `answers` is unique on `(house_id, question_id)`; `option_id` supports
  comma-separated multi-choice IDs.
- `house_images.filename` may be an R2 object key, an imgbb URL, a scraped external URL, or `/images/<id>` for the database fallback.
- `image_blobs` stores base64 bytes with `content_type` and `size`; it is the always-available storage fallback when R2/imgbb credentials are absent.
- `scraped_properties.url` is unique and nullable (HTML/demo imports).
- `property_reports.property_ids` is a JSON array of scraped property IDs.
- `city_info.city_name` is unique.
- `settings` is a key/value table; `ai_*` keys drive AI configuration.
- `energy_calculations`/`heating_calculations` store `parameters`/`results` as
  JSON text; `ai_analysis` is optional.
- `audit_logs` is append-only with a 30-day default retention.

---

## 7. Database topology and parity

| Deployment | Database | Adapter |
| --- | --- | --- |
| Agnol / Zephyr home server | `house-hunt-db` PostgreSQL 16 | `src/database-pg.js` when `DATABASE_URL` is set |
| Legacy Cloud Run | Cloudflare D1 | `src/database.js` (D1 HTTP) |
| Angelit state | SQLite `/data/angelit.db` | `mcp-angelit/server.py` |

The PostgreSQL schema (`db/postgres/001_init.sql`) and the D1 bootstrap schema
(`SCHEMA_SQL` in `src/database.js`) must stay column-compatible. The PostgreSQL
adapter rewrites `?` → `$n`, `datetime('now')` → `NOW()`, and
`INSERT OR REPLACE/IGNORE` → `ON CONFLICT`. Contract-level column names are the
same in both engines.

---

## 8. Verification

```bash
npm run contract:verify
```

The verifier:

1. Scans `app.js` mounts and `src/routes/*.js` for `router.get/post/put/delete`.
2. Compares the actual 85 routes with `x-route-contract`.
3. Requires every `:path` parameter to be declared with a type and required flag.
4. Requires every `req.query.*` key to be documented.
5. Validates every `x-examples` entry against its `$defs` schema.
6. Resolves every `$ref` in `report-contract.schema.json`.

A deployment is blocked if the verifier reports `FAIL`. Planned surfaces are
excluded from the route existence check but remain documented so they cannot be
silently invented later.

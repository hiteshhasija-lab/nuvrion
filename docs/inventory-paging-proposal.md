# Proposal: show the inventory a page at a time

**Status: proposed on 28 November 2026, and all five recommendations under [Decisions](#decisions) were approved the same day.** Of the [stages](#stages), only stage 0 is built; it was released in v0.1.204 on 29 November 2026. The proposal is based on the code as of v0.1.203 and on the measurements in [scale-test.md](scale-test.md); "today" below means v0.1.203.

## The problem

At 10,000 VMs the console downloads the whole list (14.9 MB) and the latest measurements (2.5 MB), then filters, sorts and draws everything in the browser. Since 0.1.203 it does this far less often, but each load costs the same:

- With 5 people loading at once, the 95th percentile was 1.5 to 3.8 s. With 20, it was 4.3 to 6.6 s. The limit is 500 ms.
- The page froze for up to 4.3 s while redrawing.

Fetching less often cannot fix either. Sending only what changed would not help: discovery runs every 5 seconds and rewrites every VM.

## What we would aim for

At 10,000 VMs:

| Measure | Target | Where it comes from |
|---|---|---|
| Every request the console makes, 20 people at once | 95th percentile 500 ms or less, errors 1% or less | The product's existing gate |
| Longest browser freeze after sign-in | 500 ms or less | New, proposed here |

## The approach

The server filters, sorts and counts. The console holds one page of 100 VMs, plus the totals it shows elsewhere. A page would be about 150 KB instead of 14.9 MB (calculated from today's size per VM, not measured). With 100 rows there is no need to draw only the visible ones.

## This is more than the inventory table

The console uses the whole list in many places. All of them have to stop before the full download can be switched off, so **most of the gain arrives only when the last one has moved**.

| Today uses the whole list | What it would use instead |
|---|---|
| Inventory table, filters and sort | A page from the server |
| The VM list in the left menu (every VM, open by default, on every page) | See decision 3 |
| Overview: totals, power and health, platform and provider cards | A summary from the server |
| Tag filter choices and counts, including tags from AWS and Azure | The summary |
| VM count on each connection, also in the delete-connection warning | The summary |
| Monitor: averages and the resource-pressure ranking (it draws every VM) | The summary, and a "top 50 by pressure" request that takes the warning and critical levels, with counts for each severity |
| Infrastructure: counts per host, datastore and network, and the VM names under each (40 shown) | Counts in the summary; a page filtered to that object |
| Search in the launcher (⌘K), and the VM picker for schedules | The page request with a search, 20 results; chosen VMs fetched by ID |
| VM names in the task list and on the Overview | A request for those IDs |
| One VM's detail and its dialogs (console, snapshots, media, settings, tags) | The request for one VM, which already exists |
| Following an operation you started: **the whole list every 0.9 s, for up to 150 s** | The request for that one VM |
| CSV export | The server builds the file |

## The server

### New requests

`GET /api/v1/resources` stays as it is. It is a published API with a check against breaking changes, and other clients may rely on getting everything. The console would use new requests, all needing `resource.view`:

| Request | Returns |
|---|---|
| `GET /api/v1/inventory/machines` | One page. Takes `page`, `pageSize` (at most 200), `search`, `platform`, `power`, `health`, `tag`, `sortKey`, `sortDirection`, `on` (a host, datastore or network) and `ids` (at most 200). Returns the matching total. Each row carries its latest measurement and the power state as the console shows it. |
| `GET /api/v1/inventory/summary` | The counts for the Overview, the tag filter, connections, Monitor and Infrastructure |
| `GET /api/v1/inventory/pressure` | The Monitor ranking |
| `POST /api/v1/inventory-export-files` | The CSV for the given filters and sort. The existing export request stays. |

Pages are numbered, not cursor-based. When sorting by values that keep changing, a cursor is no steadier than a page number, and it cannot jump to a page. Ties are broken by name, then ID.

### Where the filtering happens

What the table shows is worked out, not stored. For example, "unreachable" depends on the connection's health, "rebooting" on a running task, and the host name on a list of places it might be reported.

| | A. Shared snapshot in the API (recommended) | B. Queries in PostgreSQL |
|---|---|---|
| How | The API prepares the whole list once, shares it between everyone for a few seconds, and filters and sorts it in JavaScript | Each request is a query |
| The rules | The console's own functions, moved to a shared module, so there is **one copy** | Written a second time in SQL, and the two can drift apart |
| Database changes | None for paging itself | New columns or tables, and migrations |
| Costs | The API's memory and processor; preparing the list could delay other requests | More code and tests |
| Limit | Suits the 10,000-VM target; probably not 100,000 | Goes further |

I recommend A. The snapshot would be rebuilt only when someone asks and it is more than 5 seconds old, with one rebuild at a time. It would be discarded at once after a task, tag or connection change. **This is not yet measured.** Stage 1 measures it. If it misses the target, we move to B; the requests stay the same, so the console would not change.

## What you would see

Below the table:

```text
1–100 of 10,000        Rows per page: [100]        ‹ Previous   Page 1 of 100   Next ›
```

- Rows per page: 50, 100 or 200, remembered by the browser.
- Changing the search, a filter or the sort goes back to page 1.
- Search waits until you pause typing, and a late answer to an old search is ignored.
- The page and summary follow today's refresh rule: every 30 seconds, and at once after something happens. A VM can move to another page between refreshes if the value you sort by changes.
- The rest of the layout stays as it is.

**Saved views** need no change: they already store only the search, filters and sort. Choosing one opens page 1. The page number and page size are not saved.

**CSV export** would still contain every matching VM, not just the page, with the same columns and formula protection. The server would count the rows itself and record the export before sending the file. Today the console reports that count.

## Decisions

Approved on 28 November 2026 as recommended.

| # | Question | Today | Decision |
|---|---|---|---|
| 1 | Numbered pages, or endless scrolling? | One long table | **Numbered pages, 100 rows.** Simpler, and keyboard and screen-reader users keep a table of a known size. |
| 2 | What does the select-all box select? | Every VM matching the filters, with no limit on bulk power actions | **This page only.** The selection is kept as you change pages, up to 200 VMs (the limit tagging already has). No "select all 10,000". |
| 3 | What does the VM list in the left menu show? | Every VM | **The VMs on the current inventory page** (the first 100 by name before you open it), with a line saying how many more there are. This changes how the menu behaves. |
| 4 | What can search find? | Name, ID, platform, power, health, guest OS, host name, IP address, host, datastore and network names, and also the vCPU count and the CPU, memory and storage figures as displayed | **Keep all but the figures** (vCPU count, CPU, memory, storage), which change between refreshes. A saved view that searches for one would match differently. |
| 5 | What about a host name you typed in by hand? | It is saved in that browser only, so the server cannot search or sort by it | **Still show it, but search and sort by the reported name**, and say so where you edit it. The CSV would have the reported name too. The alternative is to store it on the server, shared by everyone and audited. That is more work, and it changes who sees it. |

One smaller difference: the database and the browser can order accented letters and mixed case slightly differently. With option A, the server does the sorting in JavaScript, so this mostly does not arise.

## A related risk this proposal does not fix

While reading the code I found a second scale limit, on the storage side. **I worked this out from the code; I have not measured it.**

- Each discovery (every 5 s by default) stores one measurement for each running VM that reports any, using one lookup and one insert for each.
- With 7,000 running VMs, a discovery every 5 seconds would be about 121 million rows a day, kept for 7 days. A slow cycle makes the next one wait, so the real figure may be lower.
- After storing them, each connection's discovery also deletes old rows by date. The only index starts with the VM, so I expect this to search the whole table.

The scale test turned background discovery off, so it did not exercise this. It matters here because sorting by CPU, memory or storage needs each VM's latest measurement, and finding that in a very large table is slow. Stage 1 would measure it. A likely fix is a table holding one latest row per VM, plus storing history less often. That needs a migration, and I would bring it to you as a separate change.

## Stages

Each stage can be released and checked on its own.

| Stage | Work | What improves |
|---|---|---|
| 0 | Following an operation fetches only that VM. **Released in v0.1.204.** | Removes the 0.9-second full download, and redraws the table only when something it shows has changed. |
| 1 | The shared rules and the page and summary requests. Extend the scale test to cover them and repeated discovery. | Nothing visible. **We decide between A and B on the results,** and learn the size of the storage risk. |
| 2 | Move the Overview, tags, connections, Monitor, Infrastructure, launcher, pickers and task names to the new requests | Little yet |
| 3 | Table paging, selection, the left menu and server-side CSV; **stop downloading the whole list** | The gain at scale |
| 4 | Run the scale test again and compare it with the targets; update the documents | Evidence |

Stage 3 is the largest and riskiest. Stages 2 and 3 change much of `apps/web/app.js`, so interface work you plan there should be agreed first.

## How we would know it is right

- **Same results as today:** on a generated estate with unreachable connections, running tasks, missing measurements and tags, every filter and sort gives the same VMs in the same order from the new request as from today's code. The agreed changes from decisions 4 and 5 are the exceptions.
- **No whole list:** a browser test fails if the console requests it.
- **Contract:** the new requests are described in the OpenAPI file and covered by the contract and permission tests.
- **Browser tests:** paging, selection across pages, saved views, export, the launcher and the pickers.
- **Scale:** the targets above, measured on the same machine as the earlier runs.

## Not included

Paging for other lists (tasks, audit, alerts), keeping the page in the address bar, choosing columns, pushing live updates to the browser, and the storage change described under the related risk.

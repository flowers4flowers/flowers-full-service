# Remove Dates from the Home Page Projects List

## 1. Goal

Remove the date column from the projects list on the home page so no project shows a date there. Once dates are no longer shown, they should not decide the order either. Projects inside each client group will follow the manual drag order of the "Projects (Published)" section in the Kirby panel. Code that only existed to fetch, sort by or style dates on this list is removed.

## 2. Current System Behaviour

- The home page (`next/app/(site)/page.js`) calls `getAboutData()` in `next/queries/aboutQuery.js`. Its third Kirby request (`projectsData`) fetches `page('Projects').children.listed`. Each project comes back with `title`, `slug`, `client`, `startDate`, `endDate` (both formatted as a four-digit year), `location`, `description` and `featuredImage`.
- Kirby returns `children.listed` in the pages' sort number order, which is the order shown in the panel.
- `page.js` groups projects by `client` into an array of `{ client, projects }` objects, keeping the order projects arrive in. It then reorders the groups to match the Site > Clients structure field and drops groups whose client is not in that list.
- `next/components/ProjectsList.js` renders each client group. Before rendering, it sorts each group's `projects` array in place with a module-level `sortByDate` comparator: newest first, using `endDate` if present, otherwise `startDate`. It then renders a `ProjectLink` for each project.
- `next/components/ProjectLink.js` renders each row as a `Link` with a two-column CSS grid (`grid-cols-[6rem_1fr]`, `lg:grid-cols-[9rem_1fr]`):
  - Column 1 holds a `<p className="listing-date">` showing the start year, plus " - endYear" when an end year exists and differs from the start year.
  - Column 2 holds the `text-content` div with the title and, on large screens, the location in brackets.
  - The hover image is absolutely positioned and does not occupy a grid cell.
- `next/styles/project.css` defines `.listing-date` in its base block (around line 13) and includes it in a large-screen font-size rule together with `.listing-heading` and `.listing-location` (around lines 121-126).

## 3. Desired Behaviour

- No date appears in any project row on the home page, at any screen size.
- Each row keeps its two-column grid. The first column stays as an empty gap of the same width (6rem on mobile, 9rem on large screens), so titles and locations stay exactly where they are now.
- Inside each client group, projects appear in the order Kirby returns them, which is the panel drag order of "Projects (Published)". No sorting happens in the front end.
- The order of client groups is unchanged: it still follows the Site > Clients structure.
- The home page's Kirby request no longer asks for `startDate` or `endDate`.
- The `.listing-date` CSS rules are removed.
- Kirby is not changed: blueprints and stored date values stay as they are. The single project page and `projectQuery.js` are not changed.

## 4. Architecture Considerations

- **Keeping the empty column:** the user wants titles to stay where they are. The grid template stays unchanged. The text block is placed explicitly in the second column with a Tailwind column-start utility, so no empty placeholder element is needed in the markup. This is cleaner than rendering an empty `<p>`, and the intent is clear from the class name. The hover image is absolutely positioned, so it is not affected by grid placement.
- **Order source:** removing the sort entirely, instead of replacing it with a different one, makes Kirby the only source of order. This works because Kirby's `children.listed` already returns pages in panel order, and the grouping reducer in `page.js` keeps arrival order within each group. No new sort key or field is needed.
- **Removing dates from the query:** after this change no home page code reads `startDate` or `endDate`, so fetching them would be dead weight. `projectQuery.js` (the single project page) also fetches them. That is out of scope and stays as it is.
- **Visible order change (flag for the user):** after deploy, the order within each group will match whatever the panel order currently is. That may differ from today's date-based order. For example, SPECIALS currently has sort number 2. The client may need to drag projects into the order they want in Kirby after this ships. The "Projects (Published)" section in `cms/site/blueprints/site.yml` and `pages/projects.yml` does not set `sortable: false`, so dragging is available there.
- **Caching:** the home page's Kirby fetch is cached for 60 seconds (`REVALIDATE_SECONDS` in `kirbyFetch.js`). Reordering in Kirby will show up on the live site after about a minute and a second reload. No change is needed. This only matters when checking the result.
- No new dependencies, files, hooks, utilities or constants are introduced.

## 5. Data Flow

1. `Home` in `page.js` calls `getAboutData()`.
2. `getAboutData()` sends three requests through `kirbyFetch`. The projects request asks for listed children of the Projects page with `title`, `slug`, `client`, `location`, `description` and `featuredImage`. It no longer asks for dates. Kirby returns them in panel sort order.
3. `page.js` groups projects by client, keeping arrival (panel) order inside each group. It then orders and filters groups by the Site > Clients structure. This logic is unchanged.
4. The ordered `projectsByClient` array is passed to `ProjectsList`.
5. `ProjectsList` maps over groups and, within each group, maps over `projects` in the order received. There is no sort step.
6. Each project object is passed to `ProjectLink`, which renders the title and location in the second grid column and leaves the first column empty.

## 6. Component Responsibilities

### `Home` (`next/app/(site)/page.js`) — no changes

- **Responsible for:** fetching home page data, grouping projects by client, ordering groups by the clients list, and rendering the description and `ProjectsList`.
- **Not responsible for:** the order of projects inside a group (it keeps arrival order) or row presentation.
- **Props:** none (route component).
- **State:** none.

### `ProjectsList` (`next/components/ProjectsList.js`) — modified

- **Responsible for:** rendering client groups and their project rows, tracking which project is hovered, and restoring scroll position on back navigation.
- **Not responsible for:** sorting projects. After this change it renders them in the order received.
- **Props:**
  - `projectsByClient`: array of `{ client: string, projects: object[] }`, required. Grouped and ordered project data.
- **State:** `activeSlug` (string or null), the slug of the hovered project. Unchanged.

### `ProjectLink` (`next/components/ProjectLink.js`) — modified

- **Responsible for:**
  - rendering one project row as a link
  - the hover image
  - hover tracking
  - click analytics
  - recording the scroll position for back navigation
- **Not responsible for:** showing any date (after this change) or deciding order.
- **Props:**
  - `project`: object, required. Uses `slug`, `title`, `location` and `featuredImage`. It no longer reads `startDate` or `endDate`.
  - `activeSlug`: string or null, required. The currently hovered slug, used to show the hover image.
  - `onHover`: function, required. Called with this project's slug on mouse enter (large screens only).
- **State:** `xValue` (number), the horizontal mouse offset for the hover image. Unchanged.

## 7. Files Affected

- `next/components/ProjectLink.js`: remove the date paragraph and place the text block in the second grid column.
- `next/components/ProjectsList.js`: remove the `sortByDate` comparator and the `.sort(sortByDate)` call so Kirby order is used.
- `next/queries/aboutQuery.js`: remove `startDate` and `endDate` from the projects selection.
- `next/styles/project.css`: remove the `.listing-date` rule and remove `.listing-date` from the large-screen font-size selector list.

## 8. Step-by-Step Implementation

### Step 1 — `next/components/ProjectLink.js`

**What changes:**

- Delete the entire `<p className="listing-date">…</p>` element, the first child of the `Link`, which builds the year string from `project.startDate` and `project.endDate`.
- On the `text-content` div, add a Tailwind utility that places it in the second grid column (`col-start-2`).
- Leave the `classes` grid template string (`grid-cols-[6rem_1fr] lg:grid-cols-[9rem_1fr]` and the gaps) unchanged.

**Why:** this removes the visible date. Without an explicit column start, the text block would auto-place into the first (6rem / 9rem) cell, so long titles would wrap badly and titles would shift left. That goes against the user's choice to keep titles in place.

**Gotchas:**

- The empty first column still adds the grid `gap`. That's intended, because it matches today's spacing.
- The text block's existing classes (`mb-2 lg:mb-0`) must be kept.
- The hover image div is `absolute` and is not placed in the grid, so it needs no change.
- Check that no other code in the file refers to the date; it doesn't.

**Connection:** after this step `ProjectLink` no longer reads date fields, so Steps 2 and 3 can remove them upstream safely.

### Step 2 — `next/components/ProjectsList.js`

**What changes:**

- Delete the module-level `sortByDate` function (the block near the top of the file, after the imports).
- In the render, replace `item.projects.sort(sortByDate).map(...)` with `item.projects.map(...)`, keeping the mapping callback exactly as it is.

**Why:** the user wants Kirby panel order. `page.js` already keeps Kirby's order inside each group, so removing the sort is enough.

**Gotchas:**

- The old `.sort()` mutated the array in place. Removing it has no side effects elsewhere because nothing else depended on the sorted order.
- Do not touch the `activeSlug` state, the `useEffect` scroll restore, or the `onMouseLeave` handler.

**Connection:** once nothing sorts by date, the dates in the query response are unused, which allows Step 3.

### Step 3 — `next/queries/aboutQuery.js`

**What changes:** in the `projectsData` request's `projects.select` object, delete the `startDate` and `endDate` keys. Leave all other keys and the other two requests unchanged.

**Why:** no home page code reads these values anymore, so fetching them is wasted work.

**Gotchas:**

- `kirbyFetch` keeps a last-good fallback keyed by the JSON request body. Changing the body means a new cache key, so the first request after deploy fetches fresh data. That's expected and harmless.
- Do not edit `projectQuery.js`. The single project page query also selects dates and is out of scope.
- Search the `next` folder for other uses of `getAboutData` to make sure no other page reads `startDate` or `endDate` from it. At the time of planning, only the home page imports it.

**Connection:** together with Steps 1 and 2, this removes the date data path from the home page completely.

### Step 4 — `next/styles/project.css`

**What changes:**

- Delete the `.listing-date { … }` rule block near the top of the file.
- In the large-screen media query, remove `.listing-date` from the comma-separated selector list. Keep `.listing-heading` and `.listing-location`, and make sure the remaining list has no trailing comma.

**Why:** the class is no longer used anywhere.

**Gotchas:**

- A trailing or doubled comma in the selector list would make the whole rule invalid, and the heading and location would lose their 20px large-screen size.
- Search the `next` folder for `listing-date` before deleting, to confirm nothing else uses it. At the time of planning, only `ProjectLink.js` and this file referenced it.

**Connection:** this is the final cleanup; nothing depends on it.

## 9. Edge Cases

- **Panel order differs from today's order:** after deploy, projects may appear in a different order within each group. This is expected. Tell the client to drag projects in the Kirby "Projects (Published)" section into the order they want.
- **Changes in Kirby not appearing immediately:** reordering or publishing takes up to about a minute plus a second reload, because of the 60-second revalidation. This is not a bug.
- **Long titles:** with the text block fixed to column 2 (`1fr`), long titles wrap inside the wide column as they do today. Check that a long title, such as "David Beckham / A Taste Worth More", still wraps cleanly on mobile.
- **Projects with no dates in Kirby:** these previously showed an empty date cell, and sorting by `new Date("")` produced an invalid date. Both problems go away with this change.
- **Hover image position:** the hover image uses the link's bounding box and mouse X. The link's size and position are unchanged, so the image should behave exactly as before. Check this on desktop.

## 10. Test Considerations

**Manual, desktop:**

- The home page shows no years in any project row.
- Titles start at the same horizontal position as before. Compare with production or a screenshot taken before the change.
- Locations still appear in brackets after titles.
- The hover image still follows the mouse and fades in and out correctly.
- Hovering a row still dims the text to 50%.

**Manual, mobile:**

- No dates appear.
- Titles keep their indent.
- The client name column and the row gap look unchanged.

**Order:**

- In Kirby, drag two projects under the same client into a new order.
- After about a minute and two reloads, the home page shows the new order.
- Client groups still follow the Site > Clients order.

**Regression:**

- Clicking a project still goes to `/projects/[slug]` and records the analytics event.
- Going back from a project page restores the scroll position on the home page.
- The single project page still loads correctly; it's untouched.

**Build:** `next build` (or the dev server) runs with no errors or warnings about unused variables.

**Automated:** the project has no existing test suite for these components, so none is added. If tests are introduced later, a render test for `ProjectsList` could check that projects render in input order and that no `listing-date` element exists.

## 11. Implementation Order

1. **`next/components/ProjectLink.js`** (existing file, modified): remove the date paragraph and put the text block in grid column 2. This comes first because it is the only consumer of the date values, so it must stop reading them before they are removed upstream.
2. **`next/components/ProjectsList.js`** (existing file, modified): remove `sortByDate` and the sort call. This is the other consumer of the date values; once it's gone, order comes from Kirby.
3. **`next/queries/aboutQuery.js`** (existing file, modified): stop selecting `startDate` and `endDate` for home page projects. This is safe now that no component reads them.
4. **`next/styles/project.css`** (existing file, modified): delete the now-unused `.listing-date` styles as the final cleanup.

# Speed and sync

How the dashboard stays quick and up to date, and what was measured.

## When a page reads its data again

| What happens | What the app does |
|---|---|
| An order changes (any device) | open order pages refresh about 0.4 to 1 s later; several changes at once = one refresh |
| The live connection drops and comes back | one refresh, because missed changes are never sent again |
| The tab was hidden for over a minute, the Android app comes back, or the network returns | one refresh, even when all three happen together |
| The tab is hidden | nothing is asked; it catches up once when shown |
| A page visited before is opened again | shown at once from memory, then read again behind |
| Inventory (its tables aren't live) | an open page reads again every 3 minutes, only while on screen |
| Sign-out | what the tab remembered is dropped before the next account signs in |

Code: `lib/freshness.ts` (the rules, no browser needed), `lib/realtime.ts` (live connections), used once in `components/dashboard/Shell.tsx`.

## A lost connection during an action

The page and everything typed stay. The message says to check whether it was saved before trying again (`lib/client-action.ts`).

## Measured

Local production build, fake data (200 orders, 300 products), phone profile (4× slower CPU, Fast 4G, 165 ms), 25 ms added per database call. In ms, December 2026.

| | Target | Before | After |
|---|---:|---:|---:|
| First open, slowest role | 1000 | 1374 | 909 |
| Reload, slowest role | 1000 | 877 | 574 |
| Back to Orders: reaction | 100 | 131–334 | 54–90 |
| Punch Order, first open: reaction | 100 | 452 | 55 |
| Other tabs: reaction | 100 | 17–89 | 15–97 |
| Any tab: data on screen, slowest | 1000 | 714 | 702 |
| Search in Orders, per key | 100 | 75–94 | 9–11 |
| Open an order: reaction / data | 100 / 1000 | 24–34 / 334–350 | 25–35 / 331–352 |
| Move an order one stage | 400 | 225–243 | 212–243 |
| Open a stock row | 50 | 27 | 38 |

Long stock lists on the same profile: 5,000 products are on screen in 0.7 s, 20,000 in 2.5 s; a key in the search takes 9 to 48 ms.

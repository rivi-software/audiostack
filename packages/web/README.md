# AudioStack dashboard

The web dashboard of AudioStack: React, Vite, TypeScript and Tailwind CSS.
It is a single-page app. `bun run build` writes static files to `dist/`, and
the controller serves them. Every address that does not start with `/api` must
answer with `dist/index.html`, because the app does its own routing
(`/stations/<id>/streams`, `/listeners`, `/settings/users`, ...).

## Work on it

```sh
bun install              # once, from the repository root
cd packages/web
bun run mock             # a stand-in controller on port 3000, all data in memory
bun run dev              # the dashboard on http://localhost:5173
```

`bun run dev` sends `/api` to `http://localhost:3000`. That is the mock, or the
real controller when you run that instead. Use another address with
`API_URL=http://host:port bun run dev`.

The mock starts as a fresh installation, so the first page is "Create the admin
account". It has two stations: one on air from the studio, one on its emergency
file. Levels, listeners and uptime move. The header of `mock/server.ts` lists
the switches for trying out other states (a silent or disconnected studio, the
engine or Icecast down, a rejected configuration, a real HLS stream).

`http://localhost:5173/mock/phone.html?path=/listeners` shows any page in a
phone-sized frame.

## Checks

```sh
bun run typecheck        # the app and the mock
bun run build
```

## Where things are

| Path | What |
| --- | --- |
| `src/lib/api.ts` | The only place that calls `fetch`. A 401 anywhere shows the sign-in page. |
| `src/lib/live.tsx` | The live status stream (`/api/live`), with reconnect and a "connection lost" state. |
| `src/lib/state.ts` | Turns configuration plus live status into one answer: is this station OK? |
| `src/pages/station/draft.ts` | Editing a station: local draft, validation with the shared schema, what a save does to the broadcast. |
| `src/components/LevelMeter.tsx`, `Charts.tsx` | Meters and charts. Colours come from `src/index.css`; the series order there is fixed on purpose. |
| `src/ui/` | The few primitives the pages are built from. `icons.ts` maps the icon library to our own names. |

Types, validation rules and the codec catalogue come from `@audiostack/shared`.
The route table is in `packages/shared/src/api.ts`.

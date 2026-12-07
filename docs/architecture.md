# Architecture

Exam-study web app for TUM Entrepreneurship, built so further courses can be added as content. Decisions and their reasons are in [decisions.md](decisions.md).

## Layout

```text
content/
  courses/tum-entrepreneurship/      one folder per course
    questions.json                   question bank; fingerprinted, see contract below
    scenario-variants.json           alternative wordings, served as /variants_patch.json
    course.json                      lecture names, papers, exam date
    public/                          served unchanged: assets/ slides/ papers/ slide-previews/ transcripts/
src/
  client/                            browser app, built by Vite
    index.html                       app markup
    main.ts                          composition root, CSS imports, virtual:course
    styles/                          CSS split by area, original cascade order
    core/                            pure logic, no DOM
    state/                           effect homes, storage, preferences, bank loader, store, sync, controller
    ui/                              screens (study/, exam/, progress/, parked, settings, devices, tour), layout, bootstrap
  shared/                            for client, server and scripts: zero-dependency decoders
                                     (decode.ts), course metadata type and decoder (course.ts), exam
                                     attempt schema and merge (exams.ts), progress protocol constants,
                                     types and document decoder (progress.ts)
  server/progress/                   API handler, HTTP helpers, S3 + memory stores,
                                     proxy, Lambda transport, local API
netlify/functions/progress.mts       adapter: /api/progress -> proxy -> Lambda
aws/progress.ts                      adapter: Lambda event -> API handler -> S3
scripts/                             build-lambda.ts, render-slide-previews.ts, lib/, vite/, verify/
tests/
  content/                           node --test course/bank schema, fingerprint and asset tests
  e2e/                               Playwright user journeys
  server/                            node --test server and bundle tests
  unit/                              node --test client core and state tests
docs/
```

## Runtime

```text
Browser ──static files──> Netlify CDN (dist/client)
Browser ──/api/progress──> Netlify Function
            checks the key and derives the storage key
            rejects writes without the current progress version and course release revision
          ──Lambda invoke (credentials from Netlify Blobs, per deploy)──> Lambda
            checks the invoking deployment's release before opening the store
            validates one progress document format and writes conditionally
          ──> S3  profiles/<sha256 of key>/<base64url bank id>.json
```

Locally, `npm run dev` and `npm run preview` serve the same content and mount the same API code with an in-memory store.

## Where a change belongs

| Change                                                  | Start here                                                                                                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Card layout, labels or controls                         | The view model in `src/client/core/card-view.ts` and the DOM code in `src/client/ui/study/`.                                                                                    |
| Study behavior                                          | A command in `src/client/core/study-actions.ts` or `view-actions.ts`. Put scheduling and session rules in their existing core modules.                                          |
| Progress settings in sync and backups                   | The settings definitions in `src/shared/progress.ts`. Review the release contract before changing saved data.                                                                   |
| Browser preferences such as question order or shortcuts | The typed preferences in `src/client/state/preferences.ts`.                                                                                                                     |
| A slide reference                                       | `src/shared/reference-slide.ts` owns the selection order. The browser resolves links and the generator validates PDFs.                                                          |
| Exam mode (setup, timer, review, synced history)        | Pure rules in `src/client/core/exam/`, browser-local active exam in `src/client/state/exam-store.ts`, UI in `src/client/ui/exam/`, synced wire schema in `src/shared/exams.ts`. |

### Study state and progress

`main.ts` wires a study controller to the progress store and the screen renderer. The controller applies study and navigation commands, prepares the session and requests its save through the store. Only the controller receives the study session's edit capability. Screens can read the model and send commands. The renderer receives a prepared frame and owns DOM updates and focus.

The progress store merges and saves records independently of the renderer. A sync response can update stats in place so the current card and response draft stay on screen. Full preparation runs on a transition or when the screen needs to be drawn again. The Quick Tour displays a separate preview session.

## Layer rules

Enforced by ESLint import restrictions:

- `core/` imports nothing from `state/` or `ui/` and does not touch the DOM.
- `state/` may import `core/`; it reaches the UI only through hooks passed in at startup.
- `ui/` may import `state/` and `core/`.
- `src/server/` never imports client code; `src/shared/` imports neither client nor server code.

The [ESLint configuration](../eslint.config.ts) sets size and complexity limits for application code, adapters, scripts and tests. A stateful factory that outgrows them keeps its helpers at module scope and wires them in the factory (`createS3ProgressStore`, `createProgressProxy`, `courseContent`). Keep lint rules active in source files.

## Contract

Follow the [release runbook](deployment.md) when changing these contracts.

- **Bank fingerprint.** The browser's bank identity uses FNV-1a over the stable-stringified bank. Question signatures hash `{ id, question }`. A changed question loses its progress unless the release migrates it. The network release revision is the first 16 hex digits of SHA-256 over compact bank JSON with the `revision` field omitted. The build compares it with the small metadata used by the browser and adapters.
- **Storage names.** All `tum-entrepreneurship-*` keys in localStorage and sessionStorage, the S3 key layout and the key-derivation salt.
- **Protocol.** Reads remain available with a valid key, except stale-version reads of documents containing `exams` return 410 so older tabs reload instead of failing decode. A write requires the current progress version and course release revision on every bank. The active bank ID selects the storage slot. A stale write returns 410 and the app asks the user to reload (D15). Browser sync, the write API and saved documents share one wire decoder. One-time converters run offline or during an approved migration and stay outside the deployed application.
- **URLs.** `/`, `/questions.json`, `/variants_patch.json`, `/assets/*`, `/slides/*`, `/papers/*`, `/slide-previews/*`, `/transcripts/*`, `/api/progress`.

## Build output

- `dist/client/`: Netlify publish directory. Vite files under `static/` (immutable cache); content paths as listed above.
- `dist/lambda/` and `dist/lambda.zip`: the Lambda bundle (`aws/progress.handler`).

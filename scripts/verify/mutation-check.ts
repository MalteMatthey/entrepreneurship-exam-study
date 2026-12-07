import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { build, preview, type Plugin } from "vite";
import { host, playwrightCli, repoRoot } from "./lib.ts";
import { mutationFailure, readSuiteReport, type MutationTest, type SuiteReport } from "./mutation-report.ts";

// Usage: node scripts/verify/mutation-check.ts
// Each search must match its file exactly once. Each mutation must fail an assertion in its designated browser test.
const study: MutationTest = {
  file: "study.spec.ts",
  title: "fresh session, multiple-choice feedback, geometry, shuffle, review-again, and reload persistence"
};
const sync: MutationTest = {
  file: "sync.spec.ts",
  title: "sync uses v7 authorized GET/PUT without generation and restores records and settings in another browser"
};
const protocol = (title: string): MutationTest => ({ file: "protocol-tabs.spec.ts", title });
const retry = protocol("a 409 retries with a fresh GET, merges the other device's record and syncs");
const reload = protocol("410 on PUT and 410 on GET show the visible reload prompt while keeping local answers");
const pending = protocol("reload restores an answer from pending-progress while another tab holds the Web Lock");
const crossTab = protocol(
  "two tabs sync answers and custom banks, keep tab-local view, and recover from localStorage.clear()"
);
const corrupt = protocol(
  "corrupt localStorage stays byte-identical and offers Use synced copy and Start fresh recovery"
);

const mutations = [
  {
    name: "paused reviews still appear in Study",
    test: {
      file: "review-pause.spec.ts",
      title: "pause reviews keeps due dates intact across settings, the Due now control, tabs, and reload"
    },
    file: "src/client/core/scheduling.ts",
    search: "isDue(record, day) ? !reviewsPaused : isUnseen(record)",
    replace: "isDue(record, day) || isUnseen(record)"
  },
  {
    name: "first review interval 2 -> 3 days",
    test: study,
    file: "src/shared/progress.ts",
    search: "[2, 4, 7, 14, 21]",
    replace: "[3, 4, 7, 14, 21]"
  },
  {
    name: "sync progressVersion 8 -> 7",
    test: sync,
    file: "src/client/state/sync.ts",
    search: 'url.searchParams.set("progressVersion", currentProgressVersion);',
    replace: 'url.searchParams.set("progressVersion", "7");'
  },
  {
    name: "shuffleOptionOrder skips the last swap",
    test: study,
    file: "src/client/core/card.ts",
    search: "copy.length - 1; index > 0;",
    replace: "copy.length - 1; index > 1;"
  },
  {
    name: "review-again announcement text",
    test: study,
    file: "src/client/core/study-actions.ts",
    search: '"Review again later in this session."',
    replace: '"Review later in this session."'
  },
  {
    name: ".choice-row padding",
    test: study,
    file: "src/client/styles/question.css",
    search: "padding: 0.62rem 0.8rem;",
    replace: "padding: 0.7rem 0.8rem;"
  },
  {
    name: "sync gives up after a 409 instead of retrying",
    test: retry,
    file: "src/client/state/sync.ts",
    search: 'if (status === 409) return "retry";',
    replace: 'if (status === 409) return failed("busy");'
  },
  {
    name: "sync no longer recognises a 410",
    test: reload,
    file: "src/client/state/sync.ts",
    search: 'if (status === 410) return { kind: "reload-required", request: "PUT" };',
    replace: 'if (status === 411) return { kind: "reload-required", request: "PUT" };'
  },
  {
    name: "progress saves skip the cross-tab Web Lock",
    test: pending,
    file: "src/client/state/storage.ts",
    search: "if (!locks) return Promise.resolve(runTask(task));",
    replace: "if (true) return Promise.resolve(runTask(task));"
  },
  {
    name: "no pending-progress copy while a save waits",
    test: pending,
    file: "src/client/state/progress-store.ts",
    search: "writeTabState(deps.storage.session, target.keys, view, needsSave ? text : null);",
    replace: "writeTabState(deps.storage.session, target.keys, view, null);"
  },
  {
    name: "a reload ignores pending-progress",
    test: pending,
    file: "src/client/state/local-progress.ts",
    search: 'pending.kind === "progress"',
    replace: 'false && pending.kind === "progress"'
  },
  {
    name: "other tabs' progress writes are ignored",
    test: crossTab,
    file: "src/client/state/storage-keys.ts",
    search: 'if (profile && (key === profile.progress || key === profile.samples)) return { kind: "progress" };',
    replace: 'if (profile && key === profile.samples) return { kind: "progress" };'
  },
  {
    name: "other tabs' bank imports are ignored",
    test: crossTab,
    file: "src/client/state/storage-keys.ts",
    search: 'if (key === keys.customBank) return { kind: "custom-bank" };',
    replace: 'if (key === "") return { kind: "custom-bank" };'
  },
  {
    name: "any non-empty pair link is accepted",
    test: protocol("invalid pair link clears the hash, opens Devices, keeps key and suppresses the tour"),
    file: "src/client/state/device-key.ts",
    search: "const validLink = supplied !== null && keyPattern.test(supplied);",
    replace: "const validLink = supplied !== null && supplied.length > 0;"
  },
  {
    name: "sync uploads despite an external bank revision",
    test: {
      ...protocol("an external bank revision blocks local saves and PUTs and shows the visible reload banner"),
      assertion: "Returning online on a stale bank sends only GET requests"
    },
    file: "src/client/state/sync.ts",
    search: "if (!isCurrent() || store.isStale()) return null;",
    replace: "if (!isCurrent()) return null;"
  },
  {
    name: "sync sends an empty bankRevision",
    test: sync,
    file: "src/client/state/sync.ts",
    search: 'url.searchParams.set("bankRevision", currentBank.revision);',
    replace: 'url.searchParams.set("bankRevision", "");'
  },
  {
    name: "sync does not merge the server's records",
    test: retry,
    file: "src/client/state/sync.ts",
    search: "const { changed } = store.mergeRemote(remote.value);",
    replace: "const { changed } = { changed: false };"
  },
  {
    name: "progress save overwrites corrupt localStorage",
    test: corrupt,
    file: "src/client/state/progress-store.ts",
    search: 'return "corrupt-storage";',
    replace: "void read;"
  },
  {
    name: "corrupt recovery continues after the active bank changes",
    test: corrupt,
    file: "src/client/state/corrupt-recovery.ts",
    search:
      'const isCurrent = () => deps.isActive() && target.persist.kind === "corrupt-storage" && target.persist.text === text;',
    replace: "const isCurrent = () => true;"
  },
  {
    name: "sample rotation off -> on keeps sampleNumber 0",
    test: {
      file: "slides-variants.spec.ts",
      title: "scenario samples rotate 1 to 2 and toggling rotation syncs and immediately restores the badge"
    },
    file: "src/client/core/card.ts",
    search: "return saved && saved <= count ? saved : nextSampleForRecord(context.record, count);",
    replace: "return saved !== undefined && saved <= count ? saved : nextSampleForRecord(context.record, count);"
  },
  {
    name: "410 on GET hides reload prompt",
    test: reload,
    file: "src/client/state/sync.ts",
    search: 'if (response.status === 410) return err({ kind: "reload-required", request: "GET" });',
    replace: 'if (response.status === 410) return err(failed("unavailable"));'
  },
  {
    name: "Start fresh leaves app keys behind",
    test: {
      file: "sync.spec.ts",
      title: "Start fresh clears all app localStorage and sessionStorage keys and issues a new device key"
    },
    file: "src/client/state/device-key.ts",
    search: "const cleared = clearAppKeys(storage, keys.prefix);",
    replace: 'const cleared = clearAppKeys(storage, "\\0");'
  }
] as const;

type Mutation = (typeof mutations)[number];

process.chdir(repoRoot);
const configFile = path.join(repoRoot, "vite.config.ts");
const reporterFile = path.join(import.meta.dirname, "mutation-reporter.ts");
let scratch = "";
process.on("SIGINT", () => {
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  process.exit(130);
});

const occurrences = (text: string, search: string) => text.split(search).length - 1;

/** Applies the mutation while Vite reads the source, so the checkout itself is never modified. */
function mutationPlugin(mutation: Mutation, hits: { count: number }): Plugin {
  const target = path.join(repoRoot, mutation.file);
  return {
    name: "verify-mutation",
    enforce: "pre",
    transform(code, id) {
      if (id.split("?")[0] !== target) return null;
      if (!code.includes(mutation.search)) this.error(`${mutation.file} reached the build without the search string`);
      hits.count += 1;
      return { code: code.replace(mutation.search, () => mutation.replace), map: null };
    }
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      server.close(() => {
        if (address && typeof address === "object") resolve(address.port);
        else reject(new Error("no free port"));
      });
    });
  });
}

function runSuite(url: string, directory: string): Promise<SuiteReport> {
  const report = path.join(directory, "report.json");
  const args = [
    playwrightCli,
    "test",
    "--forbid-only",
    `--reporter=${reporterFile}`,
    `--output=${path.join(directory, "results")}`,
    "--update-snapshots=none"
  ];
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...process.env, E2E_BASE_URL: url, VERIFY_MUTATION_REPORT: report },
      stdio: ["ignore", "ignore", "pipe"]
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-2_000);
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      try {
        if (signal) throw new Error(`Playwright exited on ${signal}`);
        resolve(readSuiteReport(readFileSync(report, "utf8"), code));
      } catch (error) {
        reject(new Error([errorMessage(error), stderr.trim()].filter(Boolean).join("\n")));
      }
    });
  });
}

/** Builds into a temp outDir, serves it on a free port and runs the whole suite against it. */
async function check(mutation?: Mutation): Promise<SuiteReport> {
  scratch = mkdtempSync(path.join(os.tmpdir(), "verify-mutation-"));
  const outDir = path.join(scratch, "client");
  const hits = { count: 0 };
  try {
    await build({
      configFile,
      logLevel: "error",
      build: { outDir, emptyOutDir: true },
      plugins: mutation ? [mutationPlugin(mutation, hits)] : []
    });
    if (mutation && hits.count === 0) throw new Error(`${mutation.file} never reached the build`);
    const port = await freePort();
    const server = await preview({
      configFile,
      logLevel: "error",
      build: { outDir },
      preview: { host, port, strictPort: true, open: false }
    });
    try {
      return await runSuite(`http://${host}:${String(port)}`, scratch);
    } finally {
      await server.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    scratch = "";
  }
}

const counts = ({ tests }: SuiteReport) =>
  `${String(tests.filter(test => test.outcome === "unexpected").length)} failing, ${String(tests.filter(test => test.outcome === "expected").length)} passed, ${String(tests.filter(test => test.outcome === "skipped").length)} skipped`;
const seconds = (since: number) => `${String(Math.round((Date.now() - since) / 1000))} s`;
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

const invalid = mutations.flatMap(mutation => {
  const found = occurrences(readFileSync(path.join(repoRoot, mutation.file), "utf8"), mutation.search);
  return found === 1
    ? []
    : [`error   ${mutation.name}: search string found ${String(found)} times in ${mutation.file}`];
});
if (invalid.length) {
  console.log(invalid.join("\n"));
  process.exit(1);
}

let started = Date.now();
const control = await check();
if (control.status !== "passed" || !control.tests.some(test => test.outcome === "expected")) {
  console.log(`error   control (no mutation): ${counts(control)}`);
  for (const test of control.tests.filter(test => test.outcome === "unexpected")) {
    console.log(`[${test.project}] ${test.title}: ${test.error ?? "no error reported"}`);
  }
  process.exit(1);
}
console.log(`ok      control (no mutation): ${counts(control)} (${seconds(started)})`);

let missed = 0;
for (const mutation of mutations) {
  started = Date.now();
  try {
    const result = await check(mutation);
    const failure = mutationFailure(control, result, mutation.test);
    if (!failure) missed += 1;
    const note = failure ?? `no failed assertion in ${mutation.test.file} > ${mutation.test.title}`;
    console.log(
      `${failure ? "caught " : "MISSED "} ${mutation.name}: ${counts(result)} (${seconds(started)}) — ${note}`
    );
  } catch (error) {
    missed += 1;
    console.log(`error   ${mutation.name}: ${errorMessage(error)}`);
  }
}
if (missed) process.exitCode = 1;

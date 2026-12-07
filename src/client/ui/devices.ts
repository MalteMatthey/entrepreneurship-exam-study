import { parseJson, type Result } from "../../shared/decode.ts";
import { plural } from "../core/labels.ts";
import type { ViewAction } from "../core/view-actions.ts";
import type { DeviceConnection, DeviceKey } from "../state/device-key.ts";
import type { ProgressStore } from "../state/progress-store.ts";
import { syncStatusMessage, type SyncClient, type SyncStatus } from "../state/sync.ts";
import type { Dom } from "./dom.ts";
import { bindFileImport, copyText, downloadJson } from "./io.ts";
import type { NoticeUi } from "./notice.ts";

export interface DevicesDeps {
  readonly dom: Dom;
  readonly device: DeviceKey;
  readonly store: Pick<ProgressStore, "study" | "isStale" | "exportProgress" | "importProgress">;
  readonly sync: Pick<SyncClient, "queue">;
  readonly notice: Pick<NoticeUi, "showReloadRequired" | "clearReloadRequired">;
  readonly pageUrl: () => string;
  readonly reloadPage: () => void;
  readonly refreshStudy: () => void;
  readonly dispatchView: (action: ViewAction) => void;
  readonly requestLeaveExam?: (proceed: () => void) => void;
}

export interface DevicesUi {
  connect(): DeviceConnection["link"];
  renderSyncStatus(status: SyncStatus): void;
  showCopyResumeButton(): void;
  bindEvents(): void;
}

function renderSyncStatus(deps: DevicesDeps, status: SyncStatus): void {
  const message = syncStatusMessage(status);
  deps.dom["sync-status"].textContent = message;
  if (status.kind === "reload-required") deps.notice.showReloadRequired(message);
  else if (status.kind === "synced" && !deps.store.isStale()) deps.notice.clearReloadRequired();
}

function connect(deps: DevicesDeps): DeviceConnection["link"] {
  const { dom, device, pageUrl } = deps;
  const connection = device.connect(pageUrl());
  if (connection.cleanUrl !== null) {
    window.history.replaceState(null, "", connection.cleanUrl);
    if (connection.link === "invalid") {
      dom["progress-tools"].open = true;
      dom["progress-status"].textContent = "This resume link is incomplete.";
    }
  }
  dom["online-progress"].hidden = false;
  renderSyncStatus(deps, { kind: "syncing" });
  return connection.link;
}

function openDeviceSettings(deps: DevicesDeps): void {
  if (!deps.store.study()) return;
  deps.dispatchView({ type: "open-settings" });
  const panel = deps.dom["progress-tools"];
  panel.open = true;
  const summary = panel.querySelector("summary");
  if (summary instanceof HTMLElement) summary.focus();
}

async function copyResumeLink(deps: DevicesDeps, button: HTMLButtonElement): Promise<void> {
  if (!deps.device.key()) return;
  const url = deps.device.resumeUrl(deps.pageUrl());
  if (await copyText(url)) {
    button.textContent = "Resume link copied";
    deps.dom.announcement.textContent = "Resume link copied. Keep it private.";
    setTimeout(() => {
      button.textContent = "Copy resume link";
    }, 2000);
  } else {
    const showPairInput = () => {
      openDeviceSettings(deps);
      const input = deps.dom["pair-url"];
      input.value = url;
      deps.dom["pair-panel"].hidden = false;
      input.focus();
      input.select();
    };
    if (deps.requestLeaveExam) deps.requestLeaveExam(showPairInput);
    else showPairInput();
  }
  deps.sync.queue();
}

async function copyOldResumeLink(dom: Dom): Promise<void> {
  const link = dom["old-resume-link"];
  if (await copyText(link.value)) {
    dom["copy-old-resume"].textContent = "Current link copied";
  } else {
    link.focus();
    link.select();
  }
}

function importStatusMessage(result: {
  readonly matched: number;
  readonly settingsChanged: boolean;
  readonly examsAdded: number;
}): string {
  const parts: string[] = [];
  if (result.matched) parts.push(`progress for ${String(result.matched)} ${plural(result.matched, "question")}`);
  if (result.examsAdded) parts.push(`${String(result.examsAdded)} ${plural(result.examsAdded, "exam")}`);
  if (parts.length) return `Merged ${parts.join(" and ")}.`;
  return result.settingsChanged
    ? "Review schedule imported."
    : "No question records or exams in this file match the current bank.";
}

function handleProgressImport(deps: DevicesDeps, file: Result<string, string>): void {
  const { dom, store, sync, refreshStudy } = deps;
  if (!store.study()) return;
  if (!file.ok) {
    dom["progress-status"].textContent = file.error;
    return;
  }
  const parsed = parseJson(file.value);
  if (!parsed.ok) {
    dom["progress-status"].textContent = "Choose a valid progress JSON file.";
    return;
  }
  const result = store.importProgress(parsed.value);
  switch (result.kind) {
    case "wrong-file":
      dom["progress-status"].textContent = "Choose a progress file for the current question bank.";
      return;
    case "stale":
      dom["progress-status"].textContent = "Reload this question bank and try again.";
      return;
    case "storage-unavailable":
      dom["progress-status"].textContent =
        "Could not save imported exams because browser storage is unavailable or full.";
      return;
    case "merged":
      if (result.changed) refreshStudy();
      dom["progress-status"].textContent = importStatusMessage(result);
      sync.queue();
  }
}

function bindResetEvents(deps: DevicesDeps): void {
  const { dom, device, store, pageUrl, reloadPage } = deps;
  dom["open-reset"].addEventListener("click", () => {
    if (!device.key() || !store.study()) return;
    dom["old-resume-link"].value = device.resumeUrl(pageUrl());
    dom["copy-old-resume"].textContent = "Copy current link";
    dom["reset-status"].hidden = true;
    dom["reset-dialog"].showModal();
  });
  dom["copy-old-resume"].addEventListener("click", () => {
    void copyOldResumeLink(dom);
  });
  dom["confirm-reset"].addEventListener("click", () => {
    if (!device.key() || !store.study()) return;
    if (!device.replace()) {
      dom["reset-status"].textContent = "Your browser is blocking storage. Allow site storage and try again.";
      dom["reset-status"].hidden = false;
      return;
    }
    reloadPage();
  });
}

function bindEvents(deps: DevicesDeps): void {
  const { dom, store } = deps;
  dom["progress-link"].addEventListener("click", () => {
    const proceed = () => {
      openDeviceSettings(deps);
    };
    if (deps.requestLeaveExam) deps.requestLeaveExam(proceed);
    else proceed();
  });
  for (const button of [dom["copy-resume"], dom["settings-copy-resume"]]) {
    button.addEventListener("click", () => {
      void copyResumeLink(deps, button);
    });
  }
  bindResetEvents(deps);
  dom["export-progress"].addEventListener("click", () => {
    if (!store.study()) return;
    const exported = store.exportProgress();
    if (!exported) return;
    downloadJson("study-progress.json", exported);
    dom["progress-status"].textContent = "Progress file downloaded.";
  });
  bindFileImport(dom["import-progress"], dom["progress-file"], result => {
    handleProgressImport(deps, result);
  });
}

export function createDevicesUi(deps: DevicesDeps): DevicesUi {
  return {
    connect: () => connect(deps),
    renderSyncStatus: status => {
      renderSyncStatus(deps, status);
    },
    showCopyResumeButton: () => {
      deps.dom["copy-resume"].hidden = !deps.device.key();
    },
    bindEvents: () => {
      bindEvents(deps);
    }
  };
}

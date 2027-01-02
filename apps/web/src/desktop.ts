/** Desktop lifecycle signals; business commands stay on the shared API. */
export interface DesktopBridge {
  confirmMedia?(request: { project: string; session: string; command: unknown }): Promise<boolean>;
  saveCanvas?(context: { project: string; session: string },
    plan: import("./features/library/canvasArchive.ts").CanvasPlan): Promise<{ saved?: boolean; errorCode?: string; message?: string }>;
  openCanvas?(context: { project: string; session: string }, file: File): Promise<
    import("./features/library/canvasArchive.ts").StagedCanvas | { errorCode: string; message?: string } | undefined>;
  videoPlayback?(project: string, asset: string, revision: number): Promise<string | undefined>;
  /** Desktop only: land the exported film package and wake the separate XinGe Film app. */
  openInXinGeFilm?(request: { title: string; zip: ArrayBuffer }): Promise<{ path: string; opened: boolean }>;
  /** Desktop only: open the XinGe contact window (Douyin / WeChat QR / API / GitHub). */
  showContact?(): Promise<boolean>;
  /** Desktop only: a rendered film returned from the separate XinGe Film app. */
  onFilmReturned?(callback: (film: ReturnedFilm) => void): () => void;
  registerSession(id: string): void;
  setLocale(locale: "zh-CN" | "en-US"): void;
  showMore?(): void;
  updates?: DesktopUpdates;
  /** Desktop only: Skill Center proxy through the main process network stack. */
  skillCenter?: {
    request(payload: { method: string; path: string; token?: string; body?: unknown }):
      Promise<{ status: number; body: Record<string, unknown> }>;
  };
  setExporting(active: boolean): void;
  onMigrationDone?(callback: () => void): () => void;
}

export interface ReturnedFilm {
  path: string;
  title: string;
  byteSize: number;
  /** One-time desktop-internal download URL for importing the film. */
  url: string;
}

export interface UpdateSnapshot {
  installation?: "desktop" | "editable" | "pip" | "uv" | "source" | "unknown";
  upgradeMethod?: "download" | "source" | "pip" | "uv" | "manual";
  releaseUrl?: string;
  downloadUrl?: string | null;
  current: string;
  platform: string;
  latest: string | null;
  compatible: string | null;
  notes: string;
  status: "idle" | "available" | "current" | "pending";
  checking: boolean;
  error: "network" | "timeout" | "limited" | "server" | "invalid" | "storage" | null;
  lastSuccess: number | null;
  retryAt: number | null;
  automatic: boolean;
  canAutomate: boolean;
  badge: boolean;
  skipped: string | null;
  /** Windows folder form only: one-click in-app update is available. */
  canInstall?: boolean;
  install?: {
    phase: "idle" | "downloading" | "verifying" | "extracting" | "ready" | "restarting" | "failed";
    progress: number | null;
    error: "download" | "checksum" | "extract" | "storage" | "invalid" | "unsupported" | null;
    errorDetail?: string | null;
    version: string | null;
  };
}

export interface DesktopUpdates {
  snapshot(): Promise<UpdateSnapshot>;
  check(): Promise<UpdateSnapshot>;
  setAutomatic(enabled: boolean): Promise<UpdateSnapshot>;
  skip(version: string): Promise<UpdateSnapshot>;
  install(version: string): Promise<UpdateSnapshot>;
  open(kind: "release" | "download", version: string): Promise<boolean>;
  open(kind: "releases"): Promise<boolean>;
  subscribe(listener: (snapshot: UpdateSnapshot) => void): () => void;
  onMenu?(listener: () => void): () => void;
}

declare global {
  interface Window { opendirectorDesktop?: DesktopBridge }
}

let exportsInProgress = 0;
export function desktopExportStarted(): () => void {
  exportsInProgress += 1;
  globalThis.window?.opendirectorDesktop?.setExporting(true);
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    exportsInProgress -= 1;
    globalThis.window?.opendirectorDesktop?.setExporting(exportsInProgress > 0);
  };
}

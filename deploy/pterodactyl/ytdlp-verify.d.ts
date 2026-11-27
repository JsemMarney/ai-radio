export const RELEASE_BASE: string;
export const UPDATE_INTERVAL_MS: number;
export function assetName(platform: string, arch: string): string;
export function parseSums(text: string): Map<string, string>;
export function pickSum(text: string, asset: string): string | null;
export function shouldCheckUpdate(o: {
  enabled?: boolean;
  lastCheckMs?: number;
  nowMs?: number;
  intervalMs?: number;
}): boolean;
export function autoUpdateEnabled(env?: Record<string, string | undefined>): boolean;
export function sha256File(file: string): Promise<string>;
export type FetchResult =
  | { ok: true; upToDate: boolean; sha256: string }
  | { ok: false; reason: string };
export function fetchVerified(o: {
  target: string;
  asset: string;
  log?: (m: string) => void;
  baseUrl?: string;
  currentHash?: string | null;
}): Promise<FetchResult>;
export function installVerified(bin: string, log?: (m: string) => void): Promise<FetchResult>;
export function maybeUpdateYtDlp(o: {
  bin: string;
  log?: (m: string) => void;
  env?: Record<string, string | undefined>;
  nowMs?: number;
}): Promise<{ skipped: string } | FetchResult>;

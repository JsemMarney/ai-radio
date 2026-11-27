export const AUDIO: RegExp;
export const SECRET: RegExp;
export const BACKUP_NAME_RE: RegExp;
export function pragueStamp(now?: Date): { date: string; time: string; hour: number };
export function collectFiles(
  root: string,
  opts?: { withAudio?: boolean },
): Promise<{ rel: string; size: number }[]>;
export function createBackup(opts: {
  root: string;
  outDir: string;
  withAudio?: boolean;
  now?: Date;
}): Promise<{ file: string; name: string; files: number; rawBytes: number; bytes: number }>;
export function rotateBackups(outDir: string, keep?: number): Promise<string[]>;
export function hasBackupForDate(outDir: string, date: string): Promise<boolean>;
export function readTarGz(
  archive: string,
  onFile: (entry: { name: string; size: number }) => Promise<TarSink | null> | TarSink | null,
): Promise<number>;
export interface TarSink {
  write(chunk: Buffer): Promise<void> | void;
  end(): Promise<void> | void;
}

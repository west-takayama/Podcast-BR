// 使う分だけの Apps Script の型。
type GasBlob = { getBytes(): number[]; getAs(mime: string): GasBlob };
type GasRange = { getDisplayValues(): string[][]; getRichTextValues(): ({ getLinkUrl(): string | null } | null)[][]; getFormulas(): string[][] };
declare const UrlFetchApp: { fetch(url: string, options: Record<string, unknown>): { getResponseCode(): number; getAllHeaders(): Record<string, string | string[]>; getContentText(charset?: string): string; getContent(): number[] } };
declare const ScriptApp: { getOAuthToken(): string; getProjectTriggers(): { getHandlerFunction(): string }[]; deleteTrigger(trigger: unknown): void;
  newTrigger(name: string): { timeBased(): { everyMinutes(n: number): { create(): void } } } };
declare const PropertiesService: { getScriptProperties(): { getProperty(key: string): string | null; setProperty(key: string, value: string): void } };
declare const LockService: { getScriptLock(): { tryLock(ms: number): boolean; releaseLock(): void } };
declare const Utilities: { getUuid(): string; computeDigest(algorithm: unknown, value: string | number[], charset?: unknown): number[]; newBlob(data: number[], mime?: string): GasBlob;
  DigestAlgorithm: { SHA_256: unknown }; Charset: { UTF_8: unknown } };
declare const SpreadsheetApp: { openById(id: string): { getSheetByName(name: string): { getDataRange(): GasRange } | null } };
declare const Session: { getEffectiveUser(): { getEmail(): string } };
declare const MailApp: { sendEmail(to: string, subject: string, body: string): void };

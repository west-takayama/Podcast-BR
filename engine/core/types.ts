import type { Copy, Env, JobState, Mode, Network, Review, Route, Series } from "../../src/modules/publisher/engineContract";

/** Drive から分かる事実だけ。中身を読まなくても検査できる。 */
export type DriveFile = {
  id: string; name: string; mimeType: string; parentId: string; trashed: boolean; createdTime: string;
  sha256?: string; size?: number; width?: number; height?: number; durationMs?: number; owner?: string;
};
export type Media = {
  fileId: string; name: string; sha256: string; mime: string; bytes: number;
  width?: number; height?: number; durationMs?: number; alt?: string;
};
export type Approval = { by: string; at: number; source: string; fingerprint: string };
export type External = {
  requestId?: string; container?: string; uploadUrl?: string; postId?: string; url?: string; publicCopy?: string; observedAt?: number;
};
export type Job = {
  id: string; key: string; postId: string; series: Series; order: number; title: string;
  network: Network; route?: Route; copy: Copy; media: Media | null;
  /** 予定時刻(ミリ秒)。fixed は指示書どおり、auto はエンジンが割り当てた時刻。 */
  at: number; timing: "fixed" | "auto";
  /** 操作で日時を決め直した。取り込み元の日時では上書きしない。 */
  pinned?: boolean;
  state: JobState; reasons: string[]; review: Review; approval?: Approval;
  /** 納品や台帳の承認。内容が変わっていなければ、これを承認として扱う。 */
  grant?: { by: string; source: string };
  external: External; attempts: number; retryAt?: number; sentAt?: number; checkedAt?: number;
  metrics?: { at: number; views?: number; likes?: number; comments?: number; shares?: number };
  history: { at: number; state: JobState; note: string }[];
};
/** エンジンの外で予約・投稿されたもの。既存の漫画投稿キューや STUDIO の引き渡し。 */
export type Past = {
  source: string; ref: string; series?: Series; network: Network; sha256: string; at: number;
  state: "scheduled" | "published" | "unknown"; metricool: boolean; url?: string; title?: string;
};
export type Ledger = {
  schema: "bridge-radio.engine.ledger.v1"; env: Env; engineId: string; rev: number;
  jobs: Record<string, Job>; past: Past[];
  reviews: Record<string, Review>; modes: Record<Series, Mode>;
  paused: { at: number; reason: string } | null;
  commands: Record<string, number>; quotaExtra: Record<string, number>;
  receipts: Record<string, number>; alerted: string;
};

/** ひとつの投稿先・ひとつの素材。経路や時刻はまだ決まっていない。 */
export type Item = {
  postId: string; series: Series; order: number; title: string; network: Network; copy: Copy; media: Media | null;
  at?: number; review: Partial<Review>; grant?: { by: string; source: string };
};

export type Config = {
  brandId: string;
  accounts: Partial<Record<Network, string>>;
  /** 04_ショート動画(R5 の3点セット)。空なら見ない。 */
  postingFolder: string;
  /** 投稿指示JSONと素材を置くフォルダ。 */
  intakeFolders: string[];
  mangaQueue: { spreadsheetId: string; sheet: string } | null;
  folders: { requests: string; receipts: string; commands: string };
  shortNetworks: Network[];
  /** 毎日この時刻に1本。日本時間 HH:MM。 */
  slots: Record<Series, Partial<Record<Network, string>>>;
  routes: Record<Network, Route[]>;
  metricoolLimit: number;
  /** 公式APIの逃げ道が無い投稿先のために、Metricool の無料枠を残しておく本数。 */
  metricoolReserve: Partial<Record<Network, number>>;
  reviewDefaults: Partial<Record<Series, Partial<Review>>>;
  /** 公式APIに画像を渡すため、投稿の直前だけ複製を公開する。許可が要る。 */
  allowPublicCopy: boolean;
  stockWarnDays: number;
};

export type HttpRequest = { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; url: string; headers?: Record<string, string>; body?: string | number[]; contentType?: string };
export type HttpResponse = { status: number; headers: Record<string, string>; text: () => string; bytes: () => number[] };

/** 外の世界。Apps Script と試験で差し替える。すべて同期(Apps Script に合わせる)。 */
export type Ports = {
  now: () => number;
  uuid: () => string;
  sha256: (value: string | number[]) => string;
  /** 通信できなかったときは例外。応答があればどの状態番号でも返す。 */
  http: (request: HttpRequest) => HttpResponse;
  drive: {
    list: (folderId: string) => DriveFile[];
    get: (id: string) => DriveFile | null;
    /** sha256 が分かっていれば、前に読んだ中身を使い回してよい。 */
    text: (id: string, sha256?: string) => string;
    bytes: (id: string) => number[];
    create: (folderId: string, name: string, content: string) => string;
    /** 素材の複製だけを公開する。元のファイルの共有設定は変えない。 */
    publish: (media: Media, asJpeg: boolean) => { id: string; url: string };
    remove: (id: string) => void;
  };
  sheet: (spreadsheetId: string, name: string) => { text: string; url?: string }[][];
  secret: { get: (name: string) => string | null; set: (name: string, value: string) => void };
  googleToken: () => string;
  /** エンジンを動かしている本人。操作・結果のファイルは本人のものだけ受け付ける。 */
  owner: () => string;
};

export type Outcome =
  | { kind: "handoff" | "processing" | "scheduled" | "published"; note: string }
  /** 投稿されていないことが確実。retry なら時間を置いてやり直してよい。 */
  | { kind: "rejected"; note: string; retry: boolean }
  /** 投稿されたかどうか分からない。照合できるまで再送しない。 */
  | { kind: "unknown"; note: string }
  | { kind: "cancelled"; note: string }
  | { kind: "same" };
export type Context = {
  ports: Ports; config: Config;
  /** 途中経過(コンテナIDなど)を台帳へ書く。応答が失われても照合できるように、外へ出す前に呼ぶ。 */
  persist: () => void;
  /** 実ファイルを読み、承認したものと同じかを確かめて返す。違えば例外。 */
  asset: () => number[];
  /** 公開してよいか。緊急停止は公開の直前にも確かめる。 */
  mayPublish: () => boolean;
};
export interface Provider {
  /** 使えない理由。使えるなら null。 */
  unavailable: (job: Job, context: Context) => string | null;
  /** 予定時刻の何ミリ秒前から送ってよいか。 */
  lead: number;
  /** 予定時刻まで最低これだけ残っていないと受け付けない。 */
  notice: number;
  /** 予定時刻を少し過ぎていても、そのまま公開できる。 */
  catchUp: boolean;
  send: (job: Job, context: Context) => Outcome;
  check: (job: Job, context: Context) => Outcome;
  cancel: (job: Job, context: Context) => Outcome;
  measure?: (job: Job, context: Context) => Omit<NonNullable<Job["metrics"]>, "at"> | null;
}
export type { Copy, Env, JobState, Mode, Network, Review, Route, Series };

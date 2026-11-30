/* oxlint-disable eslint/max-lines -- 今の /connect の画面の状態と処理（確認・照会・送信・bunker URI）を一つのページ単位の状態に移した */
/**
 * アプリの接続の状態（docs/ui-sheets.md 1 章・2.3・4.2 の接続の行、6.1 の UI-S3）。
 *
 * 接続のシート（`/?sheet=connect`・`/clients?sheet=connect`）の中身の状態と走っている処理を、ページ（ルートの部品）が
 * 一つ持つ。シートの部品は外れても、送信と結果はページに残る（2.3「シートを閉じても、ページは閉じない」）。
 * 送信中にシートを閉じると、結果はページ（ホーム・接続アプリの一覧の上）に出る（4.1 の一か所だけ）。
 *
 * 処理（bunker URI の作成、nostrconnect:// の確認と送信、保存した結果の照会）は、今の `/connect` の画面と同じ。
 * 置き場所と表示だけを変える。
 */
import type { Permissions } from "../policy/index.ts";
import { sharedOutboundEnabled } from "../signer/outbound.ts";
import type { SharedOutbound } from "../signer/outbound-results.ts";
import type { OutboundStatus, ReviewedConnection } from "../signer/outbound-results.ts";
import type { PermissionTemplate } from "../signer/templates.ts";
import type { Account } from "./account-flow.ts";
import { app } from "./app.svelte.ts";
import { describeError } from "./messages.ts";
import { readNostrConnect, templatePermissions, type NostrConnectInfo } from "./permissions.ts";
import type { SheetGuard } from "./sheet/controller.svelte.ts";
import { pageSigner } from "./signer.ts";

declare const RIME_UI_HARNESS: boolean;

/** 保存した結果の照会と、版 2 の接続（`SharedOutbound`）。 */
export type OutboundPort = Pick<SharedOutbound, "list" | "check" | "review" | "connect">;

/** この画面で使う署名器の操作。 */
export interface ConnectSigner {
  createBunkerUri(): Promise<string>;
  connectOutbound(uri: string, permissions: Permissions): Promise<{ kind: string }>;
  readonly sharedOutbound: OutboundPort;
}

/** 接続の処理の入口。ふだんはこの端末の署名器（`pageSigner`）。 */
export interface ConnectEnv {
  /** 共有（API 版 2）のアカウント。 */
  shared(account: Account): boolean;
  /** 版 2 の QR・貼り付けでの接続が、このビルドで使える。 */
  outboundEnabled(): boolean;
  signer(account: Account): ConnectSigner;
}

const pageEnv: ConnectEnv = {
  shared: (account) => account.api.protocol === 2,
  outboundEnabled: () => sharedOutboundEnabled,
  signer: (account) => pageSigner(account),
};

let harnessEnv: ConnectEnv | undefined;

/** 試験用のビルドだけ: 本物の入口の試験で、サーバと rime-wasm の代わりの処理を使う（docs/ui-sheets.md 6.3）。 */
export function useHarnessConnectEnv(env: ConnectEnv | undefined): void {
  if (RIME_UI_HARNESS) harnessEnv = env;
}

function connectEnv(): ConnectEnv {
  return (RIME_UI_HARNESS ? harnessEnv : undefined) ?? pageEnv;
}

/** 送信の結果の文（版 1）。今の `/connect` の文のまま。 */
export interface ConnectOutcome {
  tone: "success" | "error";
  text: string;
}

/** 送信中にシートを閉じるときの確かめ（4.2 の接続の行。止まらない操作なので「閉じますか？」。L99）。 */
export const SENDING_GUARD: SheetGuard = {
  stage: "connect-sending",
  reason: "接続を送っている間は、下に引いても外を押しても閉じません。",
  closeLabel: "閉じる…",
  title: "閉じますか？",
  body: "この接続の試行は、閉じても止まるとは限りません。結果は、この画面と「接続アプリ」で確かめられます。",
  stay: "シートに戻る",
  leave: "閉じる",
};

export const CONNECTED = "つながりました。クライアントの画面で確かめてください。";
export const NOT_CONNECTED =
  "つなげませんでした。クライアントの Relay に届かなかった可能性があります。もう一度試す場合は、内容を確かめ直してから承認してください。";

// oxlint-disable-next-line eslint/max-classes-per-file -- the flow is one class
export class ConnectFlow {
  /** 作った bunker URI。シートを閉じると消す（4.2: 閉じると、この URI はもう表示しない）。 */
  bunker = $state("");
  /** シートの中だけの誤り（形式の誤り・読み取りの失敗・bunker URI の作成の失敗）。閉じると消す。 */
  error = $state("");
  /** 送信の結果（版 1）。閉じたあとはページに出る。 */
  outcome = $state<ConnectOutcome>();
  busy = $state(false);
  /** 「つなぐ」を押したあと、送信が終わるまで（4.2 のガード）。 */
  sending = $state(false);
  pasted = $state("");
  scanning = $state(false);
  // 確認した URI と、その表示内容を一緒に持つ。入力を変えたら破棄する。
  // `id` は確認ごとに変わり、権限の編集状態を確認の対象に結び付ける。
  confirmed = $state<{ id: number; uri: string; info: NostrConnectInfo }>();
  results = $state<Record<string, OutboundStatus>>({});
  reviewed = $state<ReviewedConnection>();
  reviewUnavailable = $state(false);
  template = $state<PermissionTemplate>("minimal");

  readonly shared = $derived(app.account !== undefined && connectEnv().shared(app.account));
  readonly outboundEnabled = $derived(connectEnv().outboundEnabled());
  readonly outbound = $derived(
    this.shared && this.outboundEnabled && app.account !== undefined
      ? connectEnv().signer(app.account).sharedOutbound
      : undefined,
  );
  readonly targetStatus = $derived(
    this.confirmed === undefined ? undefined : this.results[this.confirmed.info.client],
  );
  readonly mayApprove = $derived(
    !this.shared ||
      this.targetStatus?.kind === "missing" ||
      this.targetStatus?.kind === "released" ||
      this.targetStatus?.kind === "needs_input" ||
      (this.reviewed !== undefined &&
        this.reviewed.client === this.confirmed?.info.client &&
        this.reviewed.state !== "blocked"),
  );
  /** 送信中だけのガード。 */
  readonly guard = $derived<SheetGuard | null>(this.sending ? SENDING_GUARD : null);
  /** 保存した結果のうち、出すもの（`missing` は出さない）。 */
  readonly shownResults = $derived(
    Object.entries(this.results).filter(([, result]) => result.kind !== "missing"),
  );

  #confirmations = 0;
  /** bunker URI の作成ごとの番号。シートを閉じたら進め、閉じる前に始めた作成の結果を出さない。 */
  #bunkerRun = 0;

  constructor() {
    $effect(() => {
      const signer = this.outbound;
      this.results = {};
      this.reviewed = undefined;
      this.reviewUnavailable = false;
      return signer === undefined ? undefined : this.#watch(signer);
    });
  }

  /** 保存した結果を、表示中に定期的に照会する（今の `/connect` の画面と同じ間隔と契機）。返した関数で止める。 */
  #watch(signer: OutboundPort): () => void {
    let checking = false;
    const refresh = async (): Promise<void> => {
      if (checking || this.busy || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const clients = await signer.list();
        if (this.outbound !== signer) return;
        const selected = this.confirmed?.info.client;
        if (selected !== undefined && !clients.includes(selected)) clients.push(selected);
        await Promise.all(clients.map((client) => this.check(client)));
      } finally {
        checking = false;
      }
    };
    const wake = (): void => {
      void refresh().catch(() => {});
    };
    queueMicrotask(wake);
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    const interval = setInterval(wake, 3000);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
    };
  }

  /** 期限を過ぎた試行は、接続一覧の今の状態を確かめてから承認し直す。 */
  canReview(status: OutboundStatus | undefined): boolean {
    return (
      status?.kind === "unknown" ||
      (status?.kind === "completed" && (app.account?.api.now() ?? 0) >= status.deadline)
    );
  }

  #confirm(uri: string, info: NostrConnectInfo): void {
    // 確認の対象が変わったら、テンプレートの選択も既定（最小）に戻す。
    this.template = "minimal";
    this.confirmed = { id: (this.#confirmations += 1), uri, info };
    this.reviewed = undefined;
    this.reviewUnavailable = false;
    if (this.outbound !== undefined) {
      delete this.results[info.client];
      void this.check(info.client);
    }
  }

  async check(client: string, manual = false): Promise<void> {
    const signer = this.outbound;
    if (signer === undefined) return;
    try {
      const status = await signer.check(client, manual);
      if (this.outbound === signer) this.results[client] = status;
    } catch {
      if (this.outbound === signer && manual) this.reviewUnavailable = true;
    }
  }

  async reviewConnection(): Promise<void> {
    const target = this.confirmed;
    const signer = this.outbound;
    if (target === undefined || signer === undefined || this.busy) return;
    this.#clearErrors();
    this.busy = true;
    this.reviewed = undefined;
    this.reviewUnavailable = false;
    try {
      const status = await signer.check(target.info.client, true);
      if (this.outbound !== signer || this.confirmed?.id !== target.id) return;
      this.results[target.info.client] = status;
      if (status.kind === "released") return;
      const review = await signer.review(target.info.client);
      if (this.outbound !== signer || this.confirmed?.id !== target.id) return;
      this.reviewed = review;
      this.reviewUnavailable = review === undefined;
    } catch {
      if (this.outbound === signer && this.confirmed?.id === target.id)
        this.reviewUnavailable = true;
    } finally {
      this.busy = false;
    }
  }

  async makeBunker(): Promise<void> {
    const account = app.account;
    if (account === undefined || this.busy) return;
    const run = (this.#bunkerRun += 1);
    this.busy = true;
    this.#clearErrors();
    this.bunker = "";
    try {
      const uri = await connectEnv().signer(account).createBunkerUri();
      if (run === this.#bunkerRun) this.bunker = uri;
    } catch (cause) {
      if (run === this.#bunkerRun) this.error = describeError(cause);
    } finally {
      this.busy = false;
    }
  }

  /** 貼り付けた文字列を確かめる。読み取り中は確かめない（確認の対象は一つだけ）。 */
  inspect(): void {
    if (this.scanning) return;
    this.error = "";
    this.outcome = undefined;
    const uri = this.pasted.trim();
    const info = readNostrConnect(uri);
    if (info === null) this.confirmed = undefined;
    else this.#confirm(uri, info);
    if (info === null) {
      this.error =
        "nostrconnect:// の形式ではありません。クライアントが出したコードをそのまま貼ってください。";
    }
  }

  startScan(): void {
    if (this.busy || this.scanning) return;
    this.error = "";
    this.outcome = undefined;
    this.confirmed = undefined;
    this.scanning = true;
  }

  /** 読んだ文字列は検査だけに使い、記録も遷移もしない。確認するまで接続は始めない。 */
  scanned(text: string): void {
    if (!this.scanning) return;
    this.scanning = false;
    const info = readNostrConnect(text);
    if (info === null) {
      this.error =
        "接続用の QR コード（nostrconnect://）ではありません。下の欄にコードを貼り付けてください。";
      return;
    }
    this.pasted = text;
    this.#confirm(text, info);
  }

  scanFailed(message: string): void {
    this.scanning = false;
    this.error = message;
  }

  /** 入力を変えたら、確認を破棄する。 */
  edited(): void {
    this.confirmed = undefined;
  }

  /** 「やめる」: 確認を破棄する。接続しない。 */
  discard(): void {
    this.confirmed = undefined;
  }

  async connect(): Promise<void> {
    const account = app.account;
    const target = this.confirmed;
    if (account === undefined || target === undefined || this.busy || !this.mayApprove) return;
    const review = this.reviewed;
    const env = connectEnv();
    // 承認は送信の開始時に消費する。失敗の後は改めて内容を確認してから承認する。
    this.confirmed = undefined;
    this.reviewed = undefined;
    this.busy = true;
    this.sending = true;
    this.#clearErrors();
    try {
      if (this.shared) {
        const outbound = this.outbound;
        if (outbound === undefined) return;
        const result = await outbound.connect(target.uri, this.template, review);
        if (app.account !== account) return;
        this.results[target.info.client] = result;
        if (result.kind === "completed") this.#clearPasted(target.uri);
        return;
      }
      const permissions = templatePermissions(this.template, target.info.requestedRaw);
      const result = await env.signer(account).connectOutbound(target.uri, permissions);
      if (result.kind === "completed") {
        this.outcome = { tone: "success", text: CONNECTED };
        this.#clearPasted(target.uri);
      } else {
        this.outcome = { tone: "error", text: NOT_CONNECTED };
      }
    } catch (cause) {
      this.outcome = { tone: "error", text: describeError(cause) };
    } finally {
      this.busy = false;
      this.sending = false;
    }
  }

  /**
   * シートを閉じた（部品が外れた）。最初の段階に戻す: 作った bunker URI・貼った文字列・確認・読み取りを消す
   * （4.2: 閉じると、この URI はもう表示しない。3.3: 開き直したシートは最初の段階から）。送信と、その結果
   * （`outcome`・保存した結果）は消さない。閉じたあとはページに出る。
   */
  sheetClosed(): void {
    this.#bunkerRun += 1;
    this.bunker = "";
    this.error = "";
    this.scanning = false;
    this.pasted = "";
    this.confirmed = undefined;
    this.reviewed = undefined;
    this.reviewUnavailable = false;
    this.template = "minimal";
  }

  /** 誤りの文だけを消す（今の画面と同じく、成功の文は次の確認・読み取りまで残す）。 */
  #clearErrors(): void {
    this.error = "";
    if (this.outcome?.tone === "error") this.outcome = undefined;
  }

  /** 送った文字列のままなら消す（閉じたあとに貼り直した、次の文字列は消さない）。 */
  #clearPasted(uri: string): void {
    if (this.pasted.trim() === uri.trim()) this.pasted = "";
  }
}

/** ページの部品の初期化の中で呼ぶ（`$effect` を使う）。 */
export function createConnectFlow(): ConnectFlow {
  return new ConnectFlow();
}

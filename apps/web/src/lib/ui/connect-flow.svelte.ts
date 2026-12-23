/* oxlint-disable eslint/max-lines, import/max-dependencies -- 接続の画面の配線の入口（今の /connect の import を引き継ぐ）。今の /connect の画面の状態と処理（確認・照会・送信・bunker URI）を一つのページ単位の状態に移した */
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
import { untrack } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { current } from "../signer/ledger.ts";
import type { Permissions } from "../policy/index.ts";
import { bunkerClock } from "../sync/bunker.ts";
import type { PermissionsV2 } from "../sync/types.ts";
import type {
  OutboundStatus,
  ReviewedConnection,
  SharedOutbound,
} from "../signer/outbound-results.ts";
import { defaultTemplate, expandTemplate, type PermissionTemplate } from "../signer/templates.ts";
import type { Account } from "./account-flow.ts";
import { app } from "./app.svelte.ts";
import { bunkerSettled, bunkerStatus, type BunkerStatus } from "./bunker-status.ts";
import { describeError } from "./messages.ts";
import { BUNKER_URI_MS, within } from "./storage-stall.ts";
import { readNostrConnect, templatePermissions, type NostrConnectInfo } from "./permissions.ts";
import type { SheetGuard } from "./sheet/controller.svelte.ts";
import { pageSigner } from "./signer.ts";

declare const RIME_UI_HARNESS: boolean;

/** 保存した結果の照会と、版 2 の接続（`SharedOutbound`）。 */
export type OutboundPort = Pick<SharedOutbound, "list" | "check" | "review" | "connect">;

/** この画面で使う署名器の操作。 */
export interface ConnectSigner {
  /** `scope` は版 2 だけ（URI を作る前に選んだ範囲）。 */
  createBunkerUri(scope?: PermissionsV2): Promise<string>;
  cancelBunkerUri(secret: string): Promise<void>;
  connectOutbound(uri: string, permissions: Permissions): Promise<{ kind: string }>;
  readonly sharedOutbound: OutboundPort;
}

/** 接続の処理の入口。ふだんはこの端末の署名器（`pageSigner`）。 */
export interface ConnectEnv {
  /** 共有（API 版 2）のアカウント。 */
  shared(account: Account): boolean;
  signer(account: Account): ConnectSigner;
  /** 作った bunker URI の今の様子を、確かめた権限ログから読む（版 2。4.5）。 */
  bunkerStatus(account: Account, secret: string, expiresAt?: number): Promise<BunkerStatus>;
}

const pageEnv: ConnectEnv = {
  shared: (account) => account.api.protocol === 2,
  signer: (account) => pageSigner(account),
  bunkerStatus: async (account, secret, expiresAt) =>
    bunkerStatus(await current(account.log), secret, bunkerClock(account.api), expiresAt),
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

/**
 * 送信中に、この端末が使えなくなった（表示中の失効）ときの確かめ（差し戻し 1 の F2）。送信は止まらないが、結果は
 * この端末のページにもう出ない（L73: 確かめられる場所を言わない）。段階を分け、窓を出している間に失効したら選び直す。
 */
export const SENDING_UNAVAILABLE_GUARD: SheetGuard = {
  ...SENDING_GUARD,
  stage: "connect-sending-unavailable",
  body: "この接続の試行は、閉じても止まるとは限りません。この端末は使えない状態になったため、結果はこの端末では確かめられません。",
};

/**
 * 送信の状態（差し戻し 1 の F1）。同じ文書の中のホームと接続アプリの一覧が分け合う（今の `/connect` の一つの
 * ページと同じ排他: 送っている間は、どちらのページからも次の送信を始めない）。結果（版 1 の文・版 2 の結果）は
 * アカウントに結び付け、別のアカウントに替わったら消す。送信中の印は、アカウントによらず送信が終わるまで残す
 * （失効しても送信は止まらない）。再読み込みで消える（ページのメモリだけ。今と同じ）。
 */
const session = $state<{
  sending: boolean;
  outcome: ConnectOutcome | undefined;
  results: Record<string, OutboundStatus>;
}>({ sending: false, outcome: undefined, results: {} });
/**
 * B1 (t443 rework 2): the accounts whose bunker URI Writer call has not settled. Shared by every `ConnectFlow` of the
 * document (the home and the connected-app list each make one), so a second flow never starts a second call while
 * the first is unsettled. The call is never cancelled; reloading the page clears this with it.
 */
const issuing = new SvelteSet<string>();
/** 結果の持ち主のアカウント（同じものかを `===` で比べるので、proxy にしない）。 */
let owner = $state.raw<Account>();
/** 生きている `ConnectFlow` の数（ホーム・一覧のページ）。 */
let flows = 0;

/**
 * どのページも接続の状態を持たなくなり、送ってもいないなら、結果を消す（ホーム・一覧の外へ移ったとき。今の
 * `/connect` を離れたときと同じ）。ページの入れ替え（ホーム → 一覧）は同じ更新の中で新しいページを作るので、
 * 一拍おいて数え直す。
 */
function released(): void {
  flows -= 1;
  queueMicrotask(() => {
    if (flows > 0 || session.sending) return;
    owner = undefined;
    session.outcome = undefined;
    session.results = {};
  });
}

/** 出している bunker URI の様子を読み直す間隔。 */
const BUNKER_POLL_MS = 3000;
export const CONNECTED = "つながりました。クライアントの画面で確かめてください。";
/** B1 (t443): the bunker URI's Writer call has not settled within `BUNKER_URI_MS`. Only what is known. */
export const BUNKER_PENDING_NOTICE =
  "bunker URI の作成がまだ終わっていません。終わるまで、新しく作ることはできません。";

export const NOT_CONNECTED =
  "つなげませんでした。クライアントの Relay に届かなかった可能性があります。もう一度試す場合は、内容を確かめ直してから承認してください。";

// oxlint-disable-next-line eslint/max-classes-per-file -- the flow is one class
export class ConnectFlow {
  /** 作った bunker URI。シートを閉じると消す（4.2: 閉じると、この URI はもう表示しない）。 */
  bunker = $state("");
  /** 次に作る URI で許す範囲（版 2。作る前に選ぶ）。 */
  bunkerTemplate = $state<PermissionTemplate>(defaultTemplate);
  /** 出している URI と、それを作ったアカウント・範囲（版 2。4.5）。 */
  #issued = $state.raw<{ account: Account; secret: string; template: PermissionTemplate }>();
  /** 最後に読めた様子。まだ読めていなければ無い。 */
  #status = $state.raw<BunkerStatus>();
  /** 利用者がこのシートで取り消した。 */
  bunkerCancelled = $state(false);
  /** シートの中だけの誤り（形式の誤り・読み取りの失敗・bunker URI の作成の失敗）。閉じると消す。 */
  error = $state("");
  /** この部品の中の、bunker URI の作成・接続一覧の照会の間。 */
  #busy = $state(false);
  pasted = $state("");
  scanning = $state(false);
  // 確認した URI と、その表示内容を一緒に持つ。入力を変えたら破棄する。
  // `id` は確認ごとに変わり、権限の編集状態を確認の対象に結び付ける。
  confirmed = $state<{ id: number; uri: string; info: NostrConnectInfo }>();
  reviewed = $state<ReviewedConnection>();
  reviewUnavailable = $state(false);
  template = $state<PermissionTemplate>(defaultTemplate);

  readonly shared = $derived(app.account !== undefined && connectEnv().shared(app.account));
  readonly outbound = $derived(
    this.shared && app.account !== undefined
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
  /** 送信中だけのガード。この端末が使えなくなったら、結果を確かめられる場所を言わない文にする（F2）。 */
  readonly guard = $derived<SheetGuard | null>(
    this.sending ? (app.phase === "ready" ? SENDING_GUARD : SENDING_UNAVAILABLE_GUARD) : null,
  );
  /** 保存した結果のうち、出すもの（`missing` は出さない）。 */
  readonly shownResults = $derived(
    Object.entries(this.results).filter(([, result]) => result.kind !== "missing"),
  );

  #confirmations = 0;
  /** bunker URI の作成ごとの番号。シートを閉じたら進め、閉じる前に始めた作成の結果を出さない。 */
  #bunkerRun = 0;

  constructor() {
    flows += 1;
    $effect(() => released);
    $effect(() => {
      const account = app.account;
      void this.outbound;
      untrack(() => {
        // 別のアカウントに替わったら、前のアカウントの結果を出さない。
        if (account !== undefined && owner !== account) {
          owner = account;
          session.outcome = undefined;
          session.results = {};
        }
        this.reviewed = undefined;
        this.reviewUnavailable = false;
      });
    });
  }

  /** 出している URI の範囲と様子（版 2）。作ったアカウントが今のアカウントでなければ無い。 */
  readonly bunkerIssued = $derived(
    this.#issued !== undefined && this.#issued.account === app.account
      ? { template: this.#issued.template, status: this.#status }
      : undefined,
  );

  /**
   * 出している bunker URI の様子を、シートを開いて見ている間だけ、決まるまで読み直す（4.5）。部品の `$effect` の中で
   * 呼び、返した関数で止める。
   */
  watchBunker(): () => void {
    const issued = this.#issued;
    if (issued === undefined) return noop;
    let reading = false;
    const refresh = async (): Promise<void> => {
      if (reading || bunkerSettled(this.#status) || document.visibilityState !== "visible") return;
      reading = true;
      try {
        await this.#readBunker(issued);
      } finally {
        reading = false;
      }
    };
    const wake = (): void => {
      void refresh().catch(() => {});
    };
    queueMicrotask(wake);
    document.addEventListener("visibilitychange", wake);
    const interval = setInterval(wake, BUNKER_POLL_MS);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", wake);
    };
  }

  async #readBunker(issued: { account: Account; secret: string }): Promise<void> {
    const known = this.#status;
    const status = await connectEnv().bunkerStatus(
      issued.account,
      issued.secret,
      known?.kind === "waiting" ? known.expiresAt : undefined,
    );
    if (this.#issued !== issued || bunkerSettled(this.#status)) return;
    this.#status = status;
    // 使い終えた URI は、もう見せない。
    if (status.kind !== "waiting") this.bunker = "";
  }

  /** 「この URI を取り消す」。先にアプリが使っていたら、その結果を出す。 */
  async cancelBunker(): Promise<void> {
    const issued = this.#issued;
    if (issued === undefined || this.busy) return;
    this.#busy = true;
    this.#clearErrors();
    try {
      await connectEnv().signer(issued.account).cancelBunkerUri(issued.secret);
      await this.#readBunker(issued);
      if (this.#issued === issued && this.#status?.kind === "gone") this.bunkerCancelled = true;
    } catch (cause) {
      if (this.#issued === issued) this.error = describeError(cause);
    } finally {
      this.#busy = false;
    }
  }

  #forgetBunker(): void {
    this.bunker = "";
    this.#issued = undefined;
    this.#status = undefined;
    this.bunkerCancelled = false;
  }

  /** 「つなぐ」を押したあと、送信が終わるまで（4.2 のガード）。同じ文書のどのページの送信でも。 */
  get sending(): boolean {
    return session.sending;
  }

  /** 何かの処理の間（ボタンを押せない）。送信中は、どのページの送信でも。 */
  get busy(): boolean {
    return this.#busy || session.sending;
  }

  /** B1 (t443): an earlier 「URI を作る」 of this account (from any flow) has not finished; none starts until it has. */
  get bunkerPending(): boolean {
    const account = app.account;
    return account !== undefined && issuing.has(account.accountId);
  }

  /** 送信の結果（版 1）。閉じたあとはページに出る。 */
  get outcome(): ConnectOutcome | undefined {
    return this.#mine() ? session.outcome : undefined;
  }

  set outcome(value: ConnectOutcome | undefined) {
    if (this.#mine()) session.outcome = value;
  }

  /** 保存した結果（版 2）。照会した値と、送信が返した値。 */
  get results(): Record<string, OutboundStatus> {
    return this.#mine() ? session.results : {};
  }

  #mine(): boolean {
    return app.account !== undefined && owner === app.account;
  }

  /**
   * 保存した結果を、接続の画面（シート）を開いている間だけ定期的に照会する（今の `/connect` の画面と同じ間隔と契機。
   * 差し戻し 1 の F4: 照会は未確定の予約を送り直しうるので、シートを開いていないホーム・一覧では照会しない）。
   * 部品の `$effect` の中で呼び、返した関数で止める。
   */
  watchResults(): () => void {
    const signer = this.outbound;
    return signer === undefined ? noop : this.#watch(signer);
  }

  #watch(signer: OutboundPort): () => void {
    let checking = false;
    // 止めた（シートを閉じた）後は、新しい照会を始めない。始めた `check` の通信は取り消さない（差し戻し 2 の F6）。
    let stopped = false;
    const refresh = async (): Promise<void> => {
      if (stopped || checking || this.busy || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const clients = await signer.list();
        if (stopped || this.outbound !== signer) return;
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
      stopped = true;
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
    // 確認の対象が変わったら、テンプレートの選択も既定に戻す。
    this.template = defaultTemplate;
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
    this.#busy = true;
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
      this.#busy = false;
    }
  }

  /**
   * B1 (t442 option 5, t443): the bunker secret is a Writer-owned readwrite of the permission log, which can wait
   * forever (behind a stuck transaction of another client, the Writer lock or the network). The button stays busy at
   * most `BUNKER_URI_MS`; then the flow stops waiting (it never cancels the Writer call) and the sheet says only that
   * the URI has not been made yet (`bunkerPending`). Until that call settles no second one starts for the account, from
   * this flow or any other (`issuing`), so two secrets are never issued at once. A late result is shown only for the same attempt, the same open sheet (closing it starts a
   * new attempt) and the same account; it never clears or replaces an error of a later action.
   */
  async makeBunker(): Promise<void> {
    const account = app.account;
    if (account === undefined || this.busy || issuing.has(account.accountId)) return;
    const run = (this.#bunkerRun += 1);
    this.#busy = true;
    issuing.add(account.accountId);
    this.#clearErrors();
    this.#forgetBunker();
    const template = this.bunkerTemplate;
    const scope = this.shared ? expandTemplate(template, null) : undefined;
    const stillAsked = (): boolean => run === this.#bunkerRun && app.account === account;
    const show = (outcome: { uri: string } | { cause: unknown }, late: boolean): void => {
      if (!stillAsked()) return;
      if ("uri" in outcome) {
        this.bunker = outcome.uri;
        const secret = new URL(outcome.uri).searchParams.get("secret");
        if (scope !== undefined && secret !== null) this.#issued = { account, secret, template };
        // A late URI never clears an error of a later action.
        if (!late) this.error = "";
      } else if (!late || this.error === "") this.error = describeError(outcome.cause);
    };
    const settled = (async (): Promise<{ uri: string } | { cause: unknown }> => {
      try {
        return { uri: await connectEnv().signer(account).createBunkerUri(scope) };
      } catch (cause) {
        return { cause };
      } finally {
        issuing.delete(account.accountId);
      }
    })();
    try {
      const first = await within<Awaited<typeof settled> | null>(settled, BUNKER_URI_MS, null);
      if (first !== null) {
        show(first, false);
        return;
      }
      // The sheet says so while `bunkerPending` (BUNKER_PENDING_NOTICE).
      void (async () => {
        show(await settled, true);
      })();
    } finally {
      this.#busy = false;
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
    session.sending = true;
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
      // 送っている間に失効して別のアカウントを登録したら、前のアカウントの結果を出さない（版 2 と同じ。L107 の I1）。
      if (app.account !== account) return;
      if (result.kind === "completed") {
        this.outcome = { tone: "success", text: CONNECTED };
        this.#clearPasted(target.uri);
      } else {
        this.outcome = { tone: "error", text: NOT_CONNECTED };
      }
    } catch (cause) {
      if (app.account === account) this.outcome = { tone: "error", text: describeError(cause) };
    } finally {
      session.sending = false;
    }
  }

  /**
   * シートを閉じた（部品が外れた）。最初の段階に戻す: 作った bunker URI・貼った文字列・確認・読み取りを消す
   * （4.2: 閉じると、この URI はもう表示しない。3.3: 開き直したシートは最初の段階から）。送信と、その結果
   * （`outcome`・保存した結果）は消さない。閉じたあとはページに出る。
   */
  sheetClosed(): void {
    this.#bunkerRun += 1;
    this.#forgetBunker();
    this.bunkerTemplate = defaultTemplate;
    this.error = "";
    this.scanning = false;
    this.pasted = "";
    this.confirmed = undefined;
    this.reviewed = undefined;
    this.reviewUnavailable = false;
    this.template = defaultTemplate;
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

function noop(): void {}

/** ページの部品の初期化の中で呼ぶ（`$effect` を使う）。 */
export function createConnectFlow(): ConnectFlow {
  return new ConnectFlow();
}

import { confirmationTarget, confirmUrl, parseConfirmQuery } from "./confirm-contract.ts";

/** A notification opens the app shell. The fragment is never sent in the document request. */
export function confirmationFragment(path: unknown, origin: string): URL | null {
  const target = confirmationTarget(path, origin);
  if (target === null) return null;
  const home = new URL("/", origin);
  home.hash = `approve&${target.searchParams.toString()}`;
  return home;
}

export function confirmationFromFragment(url: URL, origin: string): URL | null {
  if (
    url.origin !== origin ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    !url.hash.startsWith("#approve&")
  )
    return null;
  const query = parseConfirmQuery(new URLSearchParams(url.hash.slice("#approve&".length)));
  return query === null
    ? null
    : new URL(confirmUrl(query.accountId, query.jobId, query.deadline), origin);
}

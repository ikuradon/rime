import type { HandleClientError } from "@sveltejs/kit/hooks";
import { isLoadFailure } from "./lib/ui/page-reopen.ts";

/** The error page has to tell files that did not arrive from an error in Rime (t568). */
export const handleError: HandleClientError = ({ error }) => {
  if (isLoadFailure(error)) return { unloaded: true };
  // As without this hook.
  console.error(error);
  return {};
};

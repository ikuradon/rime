// Which push-service endpoints the probe will store and send to. Anything else could
// make the PC (which runs the push CLI) call an arbitrary HTTPS URL.

const FIXED_HOSTS = new Set(["fcm.googleapis.com", "web.push.apple.com"]);
const HOST_PATTERNS: readonly RegExp[] = [
  /^[a-z0-9-]+\.push\.apple\.com$/u,
  /^[a-z0-9-]+\.push\.services\.mozilla\.com$/u,
  /^[a-z0-9-]+\.notify\.windows\.com$/u,
  // Chrome's FCM endpoint has been seen as jmt17.google.com.
  /^jmt\d+\.google\.com$/u,
];

function extraHosts(): string[] {
  return (process.env["RIME_PROBE_PUSH_HOSTS"] ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
}

/** True for an https URL on a known push-service host, default port, no credentials. */
export function isAllowedEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port !== "" || url.username !== "" || url.password !== "") {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return (
    FIXED_HOSTS.has(host) ||
    extraHosts().includes(host) ||
    HOST_PATTERNS.some((re) => re.test(host))
  );
}

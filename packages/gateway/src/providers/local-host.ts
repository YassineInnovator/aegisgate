// L4: a "local" provider must really be local. The privacy lock trusts `location: "local"`,
// so a local provider pointed at a remote URL would send locked requests off the machine
// (the Phase 1 smoke run hit exactly this through ANTHROPIC_BASE_URL).

/** Loopback hosts, always trusted. URL.hostname writes IPv6 in brackets: "[::1]". */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** Lower case, IPv6 brackets dropped, so "[FD00::1]" and "fd00::1" compare equal. */
function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

/**
 * Splits LOCAL_TRUSTED_HOSTS (comma-separated host names or IPs, no scheme, no port:
 * a GPU box on your own network, e.g. "gpu-box.lan,192.168.1.20") into normalized hosts.
 */
export function parseTrustedHosts(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map(normalizeHost)
    .filter((host) => host.length > 0);
}

/** True when the host is loopback (127.0.0.1, localhost, ::1) or listed in `trustedHosts`. */
export function isLocalHost(host: string, trustedHosts: readonly string[] = []): boolean {
  const normalized = normalizeHost(host);
  return LOOPBACK_HOSTS.has(normalized) || trustedHosts.some((trusted) => normalizeHost(trusted) === normalized);
}

/**
 * L4: throws unless `baseURL` points at a loopback host or one listed in `trustedHosts`.
 * The host is read with the URL parser, so "http://127.0.0.1.evil.com" and
 * "http://127.0.0.1@evil.com" are seen as the remote hosts they are.
 */
export function assertLocalBaseURL(baseURL: string, trustedHosts: readonly string[] = [], provider = "local provider"): void {
  let host: string;
  try {
    host = new URL(baseURL).hostname;
  } catch {
    throw new Error(`${provider}: baseURL is not a valid URL, so it can't be checked as local (SPEC L4).`);
  }
  if (isLocalHost(host, trustedHosts)) return;
  throw new Error(
    `${provider}: baseURL host "${host}" is not loopback (127.0.0.1, localhost, ::1) and not listed in LOCAL_TRUSTED_HOSTS. ` +
      "A local provider must not point at a remote machine: locked requests would leave it (SPEC L4).",
  );
}

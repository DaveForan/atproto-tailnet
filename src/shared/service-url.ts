/**
 * The HTTPS address of a web service (ADR-0030, ADR-0041). Server and dashboard both use it.
 */

export type TlsMode = "gateway" | "device";

export interface ServiceDomains {
  /** Domain of gateway names, or null without a gateway. */
  serviceDomain: string | null;
  /** Domain of device-mode names, or null when the coordinator has none. */
  privateServiceDomain: string | null;
}

/** The URL of a web service post, or null when the post has no HTTPS address. */
export function serviceUrl(
  post: { web?: boolean; name?: string | null; port?: number; tlsMode?: TlsMode | null },
  domains: ServiceDomains,
): string | null {
  if (!post.web || !post.name) return null;
  if (post.tlsMode === "device") {
    if (!domains.privateServiceDomain || !post.port) return null;
    // TLS ends on the device, so the URL carries the port of the application
    const port = post.port === 443 ? "" : `:${post.port}`;
    return `https://${post.name}.${domains.privateServiceDomain}${port}`;
  }
  return domains.serviceDomain ? `https://${post.name}.${domains.serviceDomain}` : null;
}

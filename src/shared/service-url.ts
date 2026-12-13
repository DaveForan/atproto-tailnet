/**
 * The HTTPS address of a web service (ADR-0030, ADR-0041, ADR-0044). Server and dashboard both use it.
 */

export type TlsMode = "gateway" | "device" | "device-public";

export interface ServiceDomains {
  /** Domain of gateway names, or null without a gateway. */
  serviceDomain: string | null;
  /** Domain of device-mode names, or null when the coordinator has none. */
  privateServiceDomain: string | null;
  /** Domain of device-mode names with a public certificate, or null when the coordinator has none. */
  deviceServiceDomain?: string | null;
}

type UrlPost = { web?: boolean; name?: string | null; port?: number; tlsMode?: TlsMode | null };

/** True when TLS ends on the member's device. */
export function isDeviceTlsMode(mode: string | null | undefined): mode is "device" | "device-public" {
  return mode === "device" || mode === "device-public";
}

/** The host name in the certificate of a device-mode web service, or null (also for gateway mode). */
export function deviceServiceHost(post: UrlPost, domains: ServiceDomains): string | null {
  if (!post.web || !post.name || !isDeviceTlsMode(post.tlsMode)) return null;
  const domain = post.tlsMode === "device" ? domains.privateServiceDomain : domains.deviceServiceDomain;
  return domain ? `${post.name}.${domain}` : null;
}

/** The URL of a web service post, or null when the post has no HTTPS address. */
export function serviceUrl(post: UrlPost, domains: ServiceDomains): string | null {
  if (!post.web || !post.name) return null;
  if (isDeviceTlsMode(post.tlsMode)) {
    const host = deviceServiceHost(post, domains);
    if (!host || !post.port) return null;
    // TLS ends on the device, so the URL carries the port of the application
    const port = post.port === 443 ? "" : `:${post.port}`;
    return `https://${host}${port}`;
  }
  return domains.serviceDomain ? `https://${post.name}.${domains.serviceDomain}` : null;
}

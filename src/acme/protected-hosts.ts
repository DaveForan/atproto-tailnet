/**
 * @module acme/protected-hosts
 * The host names of the instance itself. No certificate for a member's device may cover one of them (ADR-0044). Pure.
 */

import { config } from "../config.js";

export interface InstanceHosts {
  publicUrl: string;
  controlDomain?: string;
  coordinatorUrl: string;
  baseDomain: string;
}

function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

const isOrIsUnder = (name: string, parent: string) => name === parent || name.endsWith(`.${parent}`);

/** The hosts that serve the dashboard and the control plane. */
export function instanceHosts(cfg: InstanceHosts = config): string[] {
  const hosts = [hostOf(cfg.publicUrl), cfg.controlDomain?.toLowerCase() ?? null, hostOf(cfg.coordinatorUrl)];
  return [...new Set(hosts.filter((h): h is string => !!h))];
}

/** True when the request host is the dashboard or the control plane: no HTTP-01 answer is ever given there. */
export function isInstanceHost(host: string, cfg: InstanceHosts = config): boolean {
  const name = host.toLowerCase();
  return [hostOf(cfg.publicUrl), cfg.controlDomain?.toLowerCase()].includes(name);
}

/**
 * True when names under `domain` can be issued to members.
 * Security: a domain that is or contains a host of the instance, or that contains BASE_DOMAIN,
 * lets a member get a public certificate for the dashboard, the control plane or a tailnet address.
 * A domain under a host is permitted: the dashboard host can be the registered domain itself.
 */
export function deviceDomainIsSafe(domain: string, cfg: InstanceHosts = config): boolean {
  const d = domain.toLowerCase();
  if (isOrIsUnder(cfg.baseDomain.toLowerCase(), d)) return false;
  return !instanceHosts(cfg).some((h) => isOrIsUnder(h, d));
}

/** The label of a device service domain that is `<label>.<BASE_DOMAIN>`, else null. A tailnet must not have this address. */
export function deviceDomainLabel(domain: string | null, cfg: Pick<InstanceHosts, "baseDomain"> = config): string | null {
  if (!domain) return null;
  const d = domain.toLowerCase();
  const suffix = `.${cfg.baseDomain.toLowerCase()}`;
  if (!d.endsWith(suffix)) return null;
  const label = d.slice(0, -suffix.length);
  return label && !label.includes(".") ? label : null;
}

let knownLabel: string | null = null;

/** Keeps the label of the device service domain that the coordinator last gave, for {@link reservedDeviceLabel}. */
export function rememberDeviceDomain(domain: string | null): void {
  knownLabel = deviceDomainLabel(domain);
}

/** The label that no tailnet address and no service name may be, or null. Null until the coordinator answered once. */
export function reservedDeviceLabel(): string | null {
  return knownLabel;
}

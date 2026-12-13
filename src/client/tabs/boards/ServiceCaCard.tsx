import { Card } from "../../components/Card";
import { EmptyState } from "../../components/EmptyState";
import { useTenantData } from "../../hooks/useTenantData";
import { useMutation } from "../../hooks/useMutation";
import { serviceCaService, type ServiceCa } from "../../services/boards";
import { errorCode } from "../../lib/utils";
import { daysLeft } from "./certificate";

const REASONS: Record<string, string> = {
  not_one_certificate: "The file must hold one certificate.",
  not_a_ca: "This is not a CA certificate. Select ca.crt.",
  not_valid_now: "This CA certificate is expired or not yet valid.",
  no_name_constraints: "This CA is not limited to the private service domain. Create it with scripts/service-ca init.",
  constraints_not_critical: "The name limit of this CA is not critical. Create the CA with scripts/service-ca init.",
  permitted_outside_domain: "This CA permits names outside the private service domain of this instance.",
};

function refusal(e: unknown): string {
  const code = errorCode(e);
  if (code === "device_mode_unavailable") return "This instance does not offer services with your own CA.";
  const reason = (e as { body?: { reason?: unknown } }).body?.reason;
  if (code === "invalid_ca") return (typeof reason === "string" && REASONS[reason]) || "The dashboard accepts only a CA from scripts/service-ca init.";
  return "Could not store the CA certificate";
}

/** The certificate of the member's own CA: stored one time, then downloaded on each viewing device (ADR-0044). */
export function ServiceCaCard() {
  const { data, reload } = useTenantData<{ ca: ServiceCa | null }>(() => serviceCaService.get(), { ca: null }, [], { instanceWide: true });
  const { mutate, busy } = useMutation({ onError: refusal, reload });
  const ca = data.ca;

  const upload = (file: File | undefined) => {
    if (!file) return;
    void file.text().then((pem) =>
      mutate(() => serviceCaService.put(pem), { successMsg: "Stored. Compare the fingerprint on each device." }),
    );
  };

  return (
    <Card title="Your service CA">
      <p className="card-description">
        For services with your own certificate authority (CA). Store the CA certificate here one time, then download it on each device that opens such a service. The CA key never comes here.
      </p>
      {ca ? (
        <>
          <dl className="detail-list">
            <dt>SHA-256 fingerprint</dt>
            <dd className="mono text-sm break-all">{ca.fingerprint}</dd>
            <dt>Valid until</dt>
            <dd>{new Date(ca.notAfter).toLocaleDateString()} ({daysLeft(ca.notAfter)} days)</dd>
          </dl>
          <p className="help-text">
            Before you trust the file on a device, compare its fingerprint with the one that <span className="mono">scripts/service-ca init</span> printed. A server that is not honest could offer another CA. Only this comparison finds it.
          </p>
          <div className="form-actions">
            <a className="btn btn-sm" href={serviceCaService.downloadPath} download="tailnet-service-ca.crt">Download</a>
            <button type="button" className="btn-sm btn-ghost" disabled={busy} onClick={() => { void mutate(() => serviceCaService.remove(), { successMsg: "Removed" }); }}>
              Remove from the dashboard
            </button>
          </div>
        </>
      ) : (
        <EmptyState>No CA certificate is stored.</EmptyState>
      )}
      <label htmlFor="service-ca-file">{ca ? "Replace with another ca.crt" : "Select ca.crt"}</label>
      <input id="service-ca-file" type="file" accept=".crt,.pem,.cer" disabled={busy} onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ""; }} />
    </Card>
  );
}

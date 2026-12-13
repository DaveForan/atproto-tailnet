import { Card } from "../../components/Card";
import { Badge } from "../../components/Badge";
import { EmptyState } from "../../components/EmptyState";
import type { MyPost } from "../../services/boards";
import { safeUrl } from "../../lib/utils";
import { PostRoles } from "./RolePicker";
import { useTenant } from "../../hooks/session";
import { daysLeft } from "./certificate";

export function PrivateBoardCard({
  posts,
  baseDomain,
  onRemove,
  onRecord,
  busy = false,
}: {
  posts: MyPost[];
  baseDomain: string;
  onRemove: (postId: string) => void;
  /** Records the public certificate of a device-mode service, for the expiry warning. */
  onRecord: (postId: string, pem: string) => void;
  busy?: boolean;
}) {
  const { currentTenant } = useTenant();
  return (
    <Card title="My private board">
      <p className="card-description">Services you run for your own devices. Only you see this list.</p>
      {posts.length === 0 ? (
        <EmptyState>No private services yet.</EmptyState>
      ) : (
        <ul className="post-list">
          {posts.map((p) => (
            <li key={p.id} className="post-card">
              <div className="post-head">
                <h4>{p.title}</h4>
                <span className="mono text-sm">{p.proto} {p.port}</span>
                {p.web && <Badge variant="role">{p.tlsMode === "device" ? "TLS on the device, own CA" : p.tlsMode === "device-public" ? "TLS on the device, public certificate" : "TLS at the gateway"}</Badge>}
              </div>
              <p className="post-address">
                {safeUrl(p.url) ? (
                  <a className="mono" href={safeUrl(p.url)} target="_blank" rel="noreferrer">{p.url}</a>
                ) : (
                  <span className="mono">{p.name}.{baseDomain}</span>
                )}
                {p.device?.address && <span className="text-dim"> · {p.device.address}:{p.port} on {p.device.name}</span>}
              </p>
              {p.web && p.tlsMode === "device" && (
                <p className="help-text">The coordinator cannot read this traffic. The device needs a certificate from your own CA, and you renew it.</p>
              )}
              {p.web && p.tlsMode === "device-public" && (
                <p className="help-text">
                  The key stays on the device. To get or renew the certificate, run on that device:{" "}
                  <span className="mono break-all">scripts/service-cert request {hostOf(p.url) ?? "<address>"} --server {window.location.origin} --tailnet {currentTenant?.id ?? "<tailnet id>"} --post {p.id} --token-file &lt;file with your agent token&gt;</span>
                </p>
              )}
              {p.web && (p.tlsMode === "device" || p.tlsMode === "device-public") && (
                <CertificateLine post={p} busy={busy} onRecord={onRecord} />
              )}
              <button type="button" className="btn-sm btn-ghost" disabled={busy} onClick={() => onRemove(p.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function hostOf(url: string | null | undefined): string | null {
  try {
    return url ? new URL(url).hostname : null;
  } catch {
    return null;
  }
}

function CertificateLine({ post, busy, onRecord }: { post: MyPost; busy: boolean; onRecord: (postId: string, pem: string) => void }) {
  const cert = post.certificate;
  const left = cert ? daysLeft(cert.notAfter) : null;
  const inputId = `cert-file-${post.id}`;
  return (
    <div>
      {cert && left !== null ? (
        <p className={left < 21 ? "text-warning text-sm" : "text-dim text-sm"}>
          {left < 0
            ? `The certificate expired ${-left} day(s) ago.`
            : `The certificate is valid for ${left} more day(s), until ${new Date(cert.notAfter).toLocaleDateString()}.`}
          {left < 21 && " Renew it now."}
        </p>
      ) : (
        <p className="text-dim text-sm">
          {post.tlsMode === "device-public"
            ? "No certificate yet."
            : "No certificate is recorded, so the dashboard cannot warn you before it expires."}
        </p>
      )}
      {post.tlsMode === "device" && (
        <>
          <label htmlFor={inputId} className="text-sm">{cert ? "Record the renewed certificate (.crt)" : "Record certificate (.crt, never the key)"}</label>
          <input
            id={inputId}
            type="file"
            accept=".crt,.pem,.cer"
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = "";
              if (file) void file.text().then((pem) => onRecord(post.id, pem));
            }}
          />
        </>
      )}
    </div>
  );
}

export function MyPublicServicesCard({
  posts,
  onRemove,
  onDisconnect,
  onChanged,
  busy = false,
}: {
  posts: MyPost[];
  onRemove: (postId: string) => void;
  onDisconnect: (postId: string, userId: string) => void;
  onChanged: () => void;
  busy?: boolean;
}) {
  return (
    <Card title="My services on the public board">
      {posts.length === 0 ? (
        <EmptyState>You offer no services to the tailnet.</EmptyState>
      ) : (
        <ul className="post-list">
          {posts.map((p) => (
            <li key={p.id} className="post-card">
              <div className="post-head">
                <h4>{p.title}</h4>
                <span className="mono text-sm">{p.proto} {p.port}</span>
                <Badge variant={p.status === "approved" ? "running" : p.status === "pending" ? "pending" : "stopped"}>{p.status}</Badge>
              </div>
              {p.status === "rejected" && p.rejectReason && <p className="help-text">Reason: {p.rejectReason}</p>}
              <p className="text-dim text-sm">on {p.device?.name ?? "a device that is gone"}</p>
              <PostRoles post={p} onChanged={onChanged} />
              {p.connections && p.connections.length > 0 && (
                <ul className="item-list">
                  {p.connections.map((c) => (
                    <li key={c.userId} className="item-row">
                      <span>@{c.handle} · {c.devices} device(s)</span>
                      <button type="button"
                        className="btn-sm btn-ghost"
                        disabled={busy}
                        onClick={() => onDisconnect(p.id, c.userId)}
                      >
                        Disconnect
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              <button type="button" className="btn-sm btn-ghost" disabled={busy} onClick={() => onRemove(p.id)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

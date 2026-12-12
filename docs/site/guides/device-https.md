---
title: HTTPS That Ends on Your Device
---

# HTTPS That Ends on Your Device

A web service can use one of two modes. You select the mode for each service.

| Mode | Where TLS ends | The server of the instance reads the traffic | Address |
|------|----------------|----------------------------------------------|---------|
| Gateway (default) | The gateway of the instance | Yes | `https://<name>.<service domain>` |
| Device | Your device | No | `https://<name>.svc.internal:<port>` |

In gateway mode the gateway ends TLS, reads each request and sends it to your device. In device mode the browser talks TLS to your device. The server carries only ciphertext.

Device mode is available on the **private board** only. Only your own devices open the service.

## When to use device mode

Use device mode when the server of the instance must not read the data. Examples are source code, a password manager, and a tool that runs commands on your machine.

Use gateway mode when you want no setup, a short address, or the identity headers.

## What the coordinator can still do

Device mode protects the content of your traffic. It does not hide everything, and it does not stop every attack.

- **See metadata.** The coordinator sees which devices talk, when, and how many bytes. It knows the names of your services.
- **Deny service.** It can drop packets or remove the name.
- **Misdirect.** It can point the name at another address or put itself in the network path. It then sees ciphertext only. It cannot show a certificate that your browser accepts, so you see a certificate error. Do not continue past such an error.
- **Reach the port.** It can add a device to the tailnet and open a connection to the port of your service. To stop this, require a client certificate (see [Require a client certificate](#require-a-client-certificate)). Without one, your application must do its own sign-in.

## What you give up

- **Identity headers.** The application gets no `X-Tailnet-User-Did`, `X-Tailnet-User` or `X-Tailnet-Device` header. These come from the gateway.
- **The gateway checks.** The gateway checks access on each request. In device mode only the packet filter decides, and it checks only the start of a connection. An open connection stays open after access ends.
- **The short address.** The address has the port, unless the service listens on port 443.
- **Zero setup.** You create a certificate authority (CA), issue a certificate, configure TLS on the device, and install the CA certificate on each device that opens the service.
- **Expiry warnings.** The dashboard cannot see your certificate. You must renew it in time.
- **Other members.** They cannot open the service.

A change of mode changes the address. The browser keeps stored data for each address, so you sign in to the application again.

One service has one mode. For both paths, add two services with two names.

## Before you start

- The instance must offer device mode. If the form does not show the choice **Where the secure connection ends**, the coordinator has no private service domain.
- You need `bash` and `openssl` on the device that keeps the CA.
- The examples use the default domain `svc.internal`. The form shows the domain of your instance.

## Step 1: Create your CA

Do this one time, on one device that you trust. The CA key stays on that device.

```sh
scripts/service-ca init
```

The command writes `ca.key` and `ca.crt` to `~/.config/tailnet-service-ca`. It prints the SHA-256 fingerprint of the CA certificate. Write the fingerprint down.

- Use `--domain <domain>` if your instance uses a different private service domain. The domain must end in `.internal` or `.home.arpa`.
- Use `--dir <directory>` for a different location.
- The command does not replace a CA that exists.

The CA certificate permits only names under the domain. Protect `ca.key` as you protect a password manager. Not every platform enforces the name limit on a CA that the user installs. On such a platform, a person with the key can impersonate any site to your devices.

## Step 2: Issue a certificate for the service

```sh
scripts/service-ca issue pilot
```

The command writes `pilot.svc.internal.key` and `pilot.svc.internal.crt` to the same directory. It prints the paths and the expiry date. The name must be the name of the service on your private board.

- A certificate is valid for 397 days at most. Use `--days N` for a shorter time.
- If the service runs on a different device, copy the two files to that device. Do not copy `ca.key`.

## Step 3: End TLS on the device

The application, or a reverse proxy on the same device, must answer HTTPS with the certificate and the key.

If the application has its own TLS setting, give it the two files and continue with step 4.

### Caddy in front of an application that speaks plain HTTP

In this example the application listens on `127.0.0.1:3000`. Caddy listens on port `7443` of the tailnet address of the device (`100.64.0.5` here).

```
{
	auto_https disable_redirects
}

https://pilot.svc.internal:7443 {
	bind 100.64.0.5
	tls /home/me/.config/tailnet-service-ca/pilot.svc.internal.crt /home/me/.config/tailnet-service-ca/pilot.svc.internal.key
	reverse_proxy 127.0.0.1:3000
}
```

- Caddy uses your certificate, so it does not ask a public CA for one.
- Keep the application on `127.0.0.1`. Then no device reaches it without TLS.
- The port of the service is the port of Caddy (`7443`), not the port of the application.

### A device with a userspace Tailscale client

A userspace `tailscaled` (`--tun=userspace-networking`, usual in containers) has no network interface. It sends each connection from the tailnet to `localhost` on the same port. Caddy cannot bind the tailnet address there. Bind `127.0.0.1`:

```
https://pilot.svc.internal:7443 {
	bind 127.0.0.1
	tls /home/me/.config/tailnet-service-ca/pilot.svc.internal.crt /home/me/.config/tailnet-service-ca/pilot.svc.internal.key
	reverse_proxy 127.0.0.1:3000
}
```

- The application and Caddy must use different ports.
- Each program on that machine can also reach both ports on `localhost`.

### Require a client certificate

With this setting, the service refuses each device that does not show a certificate from your CA. A device that the coordinator adds to the tailnet has no such certificate, so it cannot open the service. Use it for a service that can run commands or show private data.

1. For each device that opens the service, create a client certificate. Run this on the device that has the CA:

   ```bash
   scripts/service-ca client phone
   ```

   The command writes `client-phone.key`, `client-phone.crt` and `client-phone.p12`. The `.p12` file contains the key and the certificate. Its password is in `client-phone.p12.pass`.

2. Tell Caddy to require the certificate:

   ```
   https://pilot.svc.internal:7443 {
   	bind 100.64.0.5
   	tls /home/me/.config/tailnet-service-ca/pilot.svc.internal.crt /home/me/.config/tailnet-service-ca/pilot.svc.internal.key {
   		client_auth {
   			mode require_and_verify
   			trust_pool file /home/me/.config/tailnet-service-ca/ca.crt
   		}
   	}
   	reverse_proxy 127.0.0.1:3000
   }
   ```

   `trust_pool` needs Caddy 2.8 or later.

3. Move the `.p12` file to the client device on a path that you trust (a cable, or a tailnet connection between your own devices). Import it:

   - **macOS:** open the file. Keychain Access asks for the password.
   - **iOS and iPadOS:** open the file, then install the profile in **Settings**.
   - **Android:** **Settings → Security → Encryption & credentials → Install a certificate → VPN & app user certificate**.
   - **Windows:** open the file and follow the import wizard (**Current User**).
   - **Linux (Chrome, Firefox):** import it in the certificate settings of the browser, on the tab for your certificates.

4. Delete the `.p12` file, the password file and the client key from the device that has the CA.

The browser asks one time which certificate to use for the address.

- A client certificate is valid for 397 days at most. Make a new one before it expires.
- There is no revocation list. If a device is lost, make a new CA and new certificates.
- A program that is not a browser (for example an installed web app on some phones) cannot always use a client certificate. Test the service on each device.

## Step 4: Add the service

1. Open the **Services** page and go to **Add a service**.
2. Select the private board, the device, the port on which TLS answers (`7443` in the example), and the name (`pilot`).
3. Select **This is a web application: give it a secure web address**.
4. Under **Where the secure connection ends**, select **On my device**.

Your private board then shows the mode and the full address, for example `https://pilot.svc.internal:7443`.

With Claude, use `publish_service` with `web: true` and `tls_mode: "device"`.

## Step 5: Install the CA certificate on each device that opens the service

Copy `ca.crt` (never `ca.key`) to the device. Before you install it, compare the fingerprint with the one from step 1:

```sh
openssl x509 -in ca.crt -noout -fingerprint -sha256
```

The dashboard does not distribute the CA certificate. A hostile server would distribute its own.

### macOS

```sh
sudo security add-trusted-cert -d -r trustRoot -k /Library/Keychains/System.keychain ca.crt
```

Or open **Keychain Access**, add the file to the **System** keychain, open the certificate, and set **Trust → Secure Sockets Layer (SSL)** to **Always Trust**.

### iOS and iPadOS

1. Send the file to the device (AirDrop or Files) and open it.
2. Open **Settings → General → VPN & Device Management** and install the profile.
3. Open **Settings → General → About → Certificate Trust Settings** and turn on full trust for the CA.

### Android

1. Copy the file to the device.
2. Open **Settings → Security & privacy → More security & privacy → Encryption & credentials → Install a certificate → CA certificate**. The path changes between vendors: search the settings for "CA certificate".

Chrome uses CA certificates that the user installs. Most other apps do not.

### Windows

In an administrator terminal:

```
certutil -addstore -f Root ca.crt
```

Or open the file, select **Install Certificate → Local Machine**, and put it in **Trusted Root Certification Authorities**.

### Linux

Debian and Ubuntu:

```sh
sudo cp ca.crt /usr/local/share/ca-certificates/tailnet-service-ca.crt
sudo update-ca-certificates
```

Fedora and RHEL:

```sh
sudo cp ca.crt /etc/pki/ca-trust/source/anchors/tailnet-service-ca.crt
sudo update-ca-trust
```

Browsers on Linux can keep their own list. In Chrome, open `chrome://certificate-manager` and import the CA. In Firefox, open **Settings → Privacy & Security → Certificates → View Certificates → Authorities → Import**.

A new device needs the CA certificate before it can open the service.

## Renew a certificate

There are no expiry warnings and there is no revocation list.

1. See the expiry date: `openssl x509 -in pilot.svc.internal.crt -noout -enddate`.
2. Before that date, run `scripts/service-ca issue pilot` again. The command replaces the key and the certificate.
3. Copy the files to the service device if necessary, and load them again (`caddy reload`, or restart the application).

The viewing devices need no change: they trust the CA, not the certificate.

If a certificate key leaks, the certificate stays valid until it expires. If the CA key leaks, create a new CA in a new directory, issue new certificates, remove the old CA certificate from each device and install the new one.

## If the address does not open

- **The name does not resolve.** The name exists only in the DNS of the tailnet. Turn off **Secure DNS** (DNS over HTTPS) in the browser and **Private DNS** on Android, or make an exception. Make sure that the Tailscale client is connected and uses the DNS of the tailnet.
- **A certificate error.** Make sure that the CA certificate is installed and trusted on this device, that the certificate is not expired, and that its name is the name of the service. If all three are correct, do not continue: something else answers for the name.
- **The connection is refused.** Make sure that TLS listens on the port of the service and on the tailnet address of the device (or on `localhost` with a userspace client).
- **The address answers "not found" on port 443 of the gateway domain.** Device-mode names are under the private service domain, not under the gateway domain. Use the address from your private board.

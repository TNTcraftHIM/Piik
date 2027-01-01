# Use frp for a fixed public Piik address

English · [简体中文](./frp.zh-CN.md) · [Documentation](./README.md)

For Piik 2.x, follow the [2.x frp instructions](https://github.com/TNTcraftHIM/Piik/blob/v2.9.0/docs/guide/frp.md#set-the-invitation-address-in-piik).

On Piik 3.x, use frp to give a desktop Piik App or a privately hosted Piik Server a fixed public address. Set up the tunnel on the hosting side. Your friends open the room invitation in their browsers.

| Where it goes | What to enter |
| --- | --- |
| Local target in frp | The local IP and port of the Piik **website**. This guide uses `127.0.0.1:8787` with the tunnel client on the Piik machine. |
| Public address in Piik | The HTTPS hostname your friends can reach, including the assigned public port. Replace the example `https://piik.example.nyat.app:21080` with yours. |

## Get a public address

### SakuraFrp (樱花映射)

1. Open the SakuraFrp launcher on the Piik machine. Sign in with the access key on the **用户信息** (User information) page of your SakuraFrp dashboard. [Launcher walkthrough](https://doc.natfrp.com/launcher/usage.html)
2. In **隧道列表** (Tunnels), create a **TCP** tunnel on a node that permits websites. Use `127.0.0.1` and Piik's local web port. Leave the remote port empty for SakuraFrp to assign it and set **自动 HTTPS** (Automatic HTTPS) to **自动** (Auto). Friends connect over HTTPS and Piik receives HTTP locally. [Web tunnel settings](https://doc.natfrp.com/app/http.html) · [Automatic HTTPS](https://doc.natfrp.com/frpc/auto-https.html)
3. Under **子域绑定** (Subdomain binding), request a `nyat.app` subdomain. Select **新建绑定** (New binding) and choose your tunnel. Start or restart the tunnel. Once the log confirms it loaded the certificate for your subdomain, copy the **hostname and public port** from the log and prepend `https://`. [Subdomain and certificate walkthrough](https://doc.natfrp.com/bestpractice/domain-bind.html)

### Self-hosted frps

Use the same [frp version](https://github.com/fatedier/frp/releases/tag/v0.72.1) on both machines. These examples were tested with 0.72.1. Set the same private, randomly generated `FRP_TOKEN` in both process environments **before** checking or starting either service. An empty or missing token makes the examples fail validation.

1. **Public server.** Save the [frps example](../../deploy/frp/frps.toml.example) as `frps.toml`. Run `frps verify -c frps.toml`, then `frps -c frps.toml`. Allow the Piik machine to reach TCP 7000. The example requires TLS and exposes the forwarded port only on `127.0.0.1:8787`.
2. **Piik machine.** Save the [frpc example](../../deploy/frp/frpc.toml.example) as `frpc.toml`. Replace `relay.example.com` with the frps hostname. Set `localPort` to Piik's web port. Keep `remotePort` at `8787` to match frps. Run `frpc verify -c frpc.toml`, then `frpc -c frpc.toml`.
3. **Public HTTPS address.** Point your domain at the public server. Replace `share.example.com` in the [nginx example](../../deploy/nginx/piik.conf.example) and install a trusted certificate for that domain. nginx accepts HTTPS on 443 and forwards HTTP and WebSocket traffic to `127.0.0.1:8787`. Keep port 8787 closed to the Internet.

## Set the public address in Piik

### Desktop App

In the launcher, select **Change settings → Public access → Your own** and enter your public HTTPS address. Match the tunnel's local target to the **Local forwarding target** shown in Piik, then select **Start Piik**.

### Existing Server

Set `PIIK_WEB_ORIGIN` to your public HTTPS address, for example `https://piik.example.nyat.app:21080`. If you already have a primary web address and want a separate invitation address, keep the primary address and set `PIIK_INVITATION_ORIGIN` to the tunnel address instead.

Restart the Server. Point frp at the Server's HTTP port (`PIIK_PORT`, default `8787`) or the published host port for a container.

Enter the origin through the port. Piik adds the room path and any private invitation details when you copy the invitation.

## Test from another network

Copy the **full invitation** from the room or show its QR code. Ask a friend to open it over cellular data. Entering the room and receiving a new chat message verifies the website and signaling path. Keep Piik and the tunnel running, start a share, then check picture and sound.

- **The page fails to load or the certificate is untrusted.** Check the invitation's hostname and public port. Look in the SakuraFrp log for a running tunnel and a certificate loaded for that subdomain. [SakuraFrp troubleshooting](https://doc.natfrp.com/faq/site-inaccessible.html)
- **Chat works but the picture will not connect.** The web tunnel is working. Picture and sound use WebRTC. Try switching one device to a phone hotspot. [Media network checks](./network.md)

<details>
<summary>Relay media through frp on a Server</summary>

Create a separate UDP tunnel and note the public IP and UDP port assigned by the provider. Keep the existing address for the web tunnel.

Forward the tunnel to `PIIK_UDP_PORT` and set `PIIK_UDP_PUBLIC_ADDRESS` to the actual public `IP:port`. Then enable [server forwarding](../../crates/server/README.md#server-forwarding) on the Server.

</details>

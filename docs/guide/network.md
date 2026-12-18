# Advanced network checks

English · [简体中文](./network.zh-CN.md) · [Troubleshooting](./troubleshooting.md)

If you run a Piik channel or manage its network, start with the symptom below. If the channel page opens and chat works, but picture, voice or file downloads will not connect, first confirm that **both the sharer and viewers have connected Piik App to this channel** (green checkmark beside **App** in the top bar; [first-step check](./troubleshooting.md#if-you-cant-watch-a-shared-picture)). Temporary tunnels, Piik Tunnel servers and `demo.piik.tv` carry signaling only, not media. If both sides have connected App (or a device stays in the browser), check the matching path below. If you cannot open the channel page or enter a room, see [Troubleshooting](./troubleshooting.md#common-problems).

- **The same invitation works in another browser:** [check WebRTC restrictions](#browser-webrtc-restrictions).
- **It works on a hotspot but not your usual network:** [compare connection options](#campus-networks-and-strict-nat).
- **Friends on different networks cannot exchange media or files:** [try a shared virtual LAN](#optional-a-virtual-lan).
- **You have discovery errors or manage the router:** [check STUN, IPv6 and mappings](#stun-ipv6-and-router-checks).

The channel connection carries text, history, message reactions and attachment
descriptions to the room host. Pictures, voice and file content use separate
peer connections. If chat also fails, first check the [channel connection and room hosting](./troubleshooting.md#if-chat-or-history-wont-load).

![Participants exchange text, history and attachment descriptions through the channel with the room host; pictures, voice and file content use peer connections.](../assets/guide/network-paths.en.svg)

## Campus networks and strict NAT

If only one viewer is affected, have that viewer switch to a phone hotspot and reopen the same invitation. Keep the sharer on their current network for this comparison. If media or file transfer works
there but not on the original network, compare that network's UDP, VPN and
firewall rules. A working web page does not establish that peer traffic is allowed.

- Try a browser profile with default WebRTC settings, as described below.
- If your group can use a shared virtual network, follow the [virtual LAN steps](#optional-a-virtual-lan).
- On a managed network, ask the network administrator about blocked UDP, or use another network.
- If you joined a channel hosted by Piik Server, ask the channel operator whether it offers
  forwarding for the affected picture, voice or file. When offered, Piik can use
  it as a fallback. If you manage the room, check **Use server forwarding** under
  **Room settings → Network**. If you turn it on, select **Save**.

Piik selects routes automatically. The App's **Public access → Automatic** options (Piik Tunnel or a Temporary tunnel via Cloudflare) carry only the channel’s webpage and signaling. Picture, voice and file content still need a working WebRTC route.
[Cloudflare Tunnel routing](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/)

## Browser WebRTC restrictions

Browser settings, VPNs and privacy extensions can block peer traffic even while
the channel connection and chat work.

1. Open the same invitation in a browser profile with default settings and no relevant privacy extensions.
2. If it works, check **WebRTC** or **IP-leak protection** in the original browser. Allow the UDP traffic needed for peer connections.
3. Retry watching, voice or the file download. Ask an administrator about centrally managed settings.

<details>
<summary>Chrome / Vivaldi settings</summary>

`disable_non_proxied_udp` restricts UDP that does not use a proxy. Chrome
extensions can control this policy without a visible browser switch. Vivaldi
offers **Settings → Privacy and Security → WebRTC IP Handling → Broadcast IP
for Best WebRTC Performance**.

Direct connections reveal network addresses to peers. Change the setting
blocking your connection, keeping other privacy settings as needed. See
[Chrome's policy reference](https://developer.chrome.com/docs/extensions/reference/api/privacy#property-network)
and [Vivaldi's privacy settings](https://help.vivaldi.com/desktop/privacy/privacy-settings/).

</details>

## STUN, IPv6 and router checks

These checks are for people reading App logs or managing the channel or router.
Only change equipment and settings you manage.

<details>
<summary>STUN discovery</summary>

STUN discovers addresses that peer connections can try. In **Local network** mode,
App supplies only its STUN address on the selected network. **Public access** and
standalone Server supply public STUN addresses by default.
Changing STUN only changes address discovery. If the channel operator already has a
TURN service, they can check compatible builds and configuration in the
[App and Server ICE configuration reference](../../crates/server/README.md#ice-server-configuration).

Choose trusted services: they receive participants' public IP addresses. The
[WebRTC connection guide](https://webrtc.org/getting-started/peer-connections)
explains discovery.

</details>

<details>
<summary>IPv6 and router mappings</summary>

When the provider, router and both devices have usable IPv6, Piik can try it
alongside IPv4. Keep IPv4 enabled too; IPv6 remains subject to firewall rules.
Consult your router's [IPv6 guidance](https://support.google.com/googlehome/answer/6361450).

Supported UPnP, PCP or NAT-PMP can let the Native App request mappings for its
peer socket; the browser does not request those mappings. A mapping does not
make an unreachable invitation page accessible. If both modem and router perform
NAT, your model's bridge/AP instructions may remove a layer. Back up settings first.
Carrier-grade NAT is upstream; ask the provider about public IPv4 or IPv6.

See manufacturer guidance on [UPnP](https://support.google.com/googlehome/answer/6274337)
and [double NAT](https://www.tp-link.com/us/support/faq/3113/).

</details>

## Optional: a virtual LAN

If friends on different networks cannot exchange pictures, voice or files, a
shared virtual LAN is one option. It must carry web traffic and WebRTC UDP,
with virtual addresses that all participants can reach. A game-only accelerator
is insufficient. Choose a tool everyone in your group can use:

- **[Tailscale](https://tailscale.com/docs/how-to/quickstart):** install it on each device and invite friends to the same private network (*tailnet*). Use the App owner's Tailscale IPv4 address (`100.x.y.z`).
- **[ZeroTier](https://docs.zerotier.com/quickstart/):** join the same network ID, then authorize the devices in its management console. Use the App owner's assigned virtual IPv4 address.
- **[UU (Chinese guide)](https://uu.163.com/blog/lan-multiplayer-guide-net.html):** use the general-purpose LAN option and join the same room. Use the App owner's UU virtual IPv4 address.
- **[Oray 蒲公英 (Chinese guide)](https://service.oray.com/question/10258.html):** install the client on the computer and phone, then join the same peer network. Allow the phone's VPN request; friends can join with their own [member credentials](https://service.oray.com/question/36199.html). In Piik, select the virtual IPv4 address of the device running Piik App from the member list.

![Join the same virtual network, select its address in the App's Local network mode, then send the channel address or room link.](../assets/guide/virtual-lan.en.svg)

1. Everyone runs the networking tool on their device and joins the same virtual network.
2. If the local channel is running in another mode, finish any active sessions and stop the local channel on the launcher (or quit and reopen Piik App).
3. Find this device’s virtual IPv4 address in the networking tool. In the Piik App launcher, select **Change settings → Local network**, choose that address and click **Open Piik**.
4. The host creates or opens the room, copies the room invitation generated by Piik and sends it to friends. Friends open the invitation to join.
5. Try sending a chat message, then try watching, voice or a file download. Everyone keeps the networking tool running. The host also keeps Piik App running.

If the virtual address changes, select the new address and send a fresh link.
Do not send `localhost`, which points to each recipient's own device.

- **Page will not open:** check whether the tool carries web traffic to the Piik App device, then review [local access and firewall rules](./troubleshooting.md#if-a-local-invitation-wont-open).
- **Chat/history will not load:** check [room hosting](./troubleshooting.md#if-chat-or-history-wont-load).
- **Chat works, but picture, voice or files do not:** check whether the tool carries WebRTC UDP between the affected devices. If one runs Piik App on Windows, ask its user to [allow UDP media through the firewall](./troubleshooting.md#if-a-local-invitation-wont-open). If the issue persists, review [WebRTC restrictions](#browser-webrtc-restrictions).
- **Microphone or remote-control permission is unavailable:** use the HTTPS invitation and review [browser permissions](./troubleshooting.md#if-you-cant-use-your-microphone-or-remote-control).

Join only with trusted friends. If the issue persists, [collect reports](./troubleshooting.md#reporting-a-problem) from the same attempt.

To give an App or Server a fixed public address, use a managed or self-hosted tunnel. [frp and SakuraFrp guide](./frp.md)

## Use an existing public address

To join a friend, paste the full link into **Open a channel or invitation** on the launcher. Follow these steps to publish your own channel under your own domain or DDNS address. If you only want a fixed HTTPS address without maintaining certificates or a reverse proxy, default **Piik Tunnel** gives one while keeping voice and video P2P-first.

1. In Piik App, open **Change settings**. Under **Public access**, choose **Your own**.
2. Enter your full HTTPS origin without a path, query or invitation fragment:
   - Standard port 443: `https://share.example.com`
   - Home DDNS on a non-443 port: include the port, such as `https://share.example.com:8443`
3. Put a reverse proxy (such as Caddy, Nginx, Lucky or a NAS reverse proxy) in front of the **Local forwarding target** shown by the App (default `http://127.0.0.1:8787`), with a trusted certificate for your domain and WebSocket forwarding enabled. Do not port-forward `8787` directly from your router: in public mode the App serves plain HTTP on loopback, and browsers require trusted HTTPS for microphone, screen sharing and WebRTC permissions.

   Minimal Caddy example (or follow the [nginx example](../../deploy/nginx/piik.conf.example)):

   ```txt
   share.example.com:8443 {
       reverse_proxy 127.0.0.1:8787
   }
   ```

4. Start the App and check the address before sending a room link.

Keep Piik App and the proxy running while friends use the room. For another fixed-address setup, see [Use frp](./frp.md).

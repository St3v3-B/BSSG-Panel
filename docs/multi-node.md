# Multi-node

One panel can drive several machines. Each machine runs the Go daemon, its own Caddy and its own MariaDB.
The panel talks to every daemon over HTTPS with a per-node token.

```text
                    +----------------+
 Browser  --------> |  Panel (main)  |
                    +--------+-------+
                             | HTTPS + node token
              +--------------+--------------+
        +-----v-----+                 +-----v-----+
        |  node1    |                 |  node2    |
        | daemon    |                 | daemon    |
        | Caddy     |                 | Caddy     |
        | MariaDB   |                 | MariaDB   |
        +-----------+                 +-----------+
```

## Adding a node

1. In **Admin, Nodes, Add node** fill in a domain for the node, for example `node2.example.com`, and its ports. The panel shows a
   one-line command with a **join code** (single use, valid for one hour; the node token is not part of it):

   ```bash
   curl -fsSL https://panel.example.com/join | sudo bash -s -- <join-code>
   ```

2. Run it as root on the new machine. The script checks the machine, offers to install Docker, waits until the node domain points to
   the machine (with a connected Cloudflare zone the panel creates the A record itself), downloads the daemon from the panel and checks
   its SHA-256, and starts the daemon, MariaDB and Caddy. The panel shows the progress live. Details and options are in the
   [admin guide](admin-guide.md#nodes-adding-machines-join).
3. Add or check the allocations for the node under **Admin, Nodes** and open the game ports in its firewall.

The older way still works. **New token** on the node page shows a new node token once, together with an install command from a git
checkout:

```bash
git clone --depth 1 https://github.com/harbor-panel/Harbor-Panel.git /opt/panel-node
PANEL_URL='https://panel.example.com' NODE_DOMAIN='node2.example.com' NODE_TOKEN='<token>' \
ACME_EMAIL='you@example.com' DAEMON_PORT='8080' SFTP_PORT='2022' \
  /opt/panel-node/deploy/install.sh --node-only --non-interactive
```

`--node-only` installs the daemon, its systemd unit, Caddy and its own MariaDB (`deploy/docker-compose.node.yml`). The node needs
`PANEL_URL`, `NODE_DOMAIN`, `NODE_TOKEN` and `ACME_EMAIL`; without Go on the machine it builds the daemon in a `golang` container.

The panel monitors every node in the background and shows `unknown` for servers on a node it cannot reach. Admins can be notified when
a node goes offline or comes back.

## Nodes as secondary nameservers

A node can also answer for all your DNS zones as an extra nameserver (Knot DNS on port 53, zones from the primary on the
panel machine via a catalog zone and TSIG-signed transfers). Add `--dns-secondary` to the join command (or to
`install.sh --node-only`), or switch it on later under **Admin, Nodes, node, DNS**, which also shows the sync per zone,
the port check and the glue records for your registrar. Open 53/udp and 53/tcp on the node. Details:
[DNS, secondary nameservers on nodes](dns.md#secondary-nameservers-on-nodes).

## A machine that is only a DNS server

A small VPS can be a nameserver without ever hosting anything. In **Admin, Nodes, Add node** tick **Only DNS** and run the
join command it shows (or `install.sh --node-only --dns-only`). Such a node:

- runs only the daemon (`NODE_ROLE=dns`) and Knot DNS: no Caddy, no MariaDB, no relay or Nginx Proxy Manager, no SFTP;
- serves the daemon over https on its public port (default 8443, certificate via DNS-01, so the node domain needs a
  connected Cloudflare zone, as for any node without domain support); open that port plus 53/udp and 53/tcp;
- shows up in Admin, Nodes with the label **Only DNS**, with its status, DNS, updates and system figures only;
- counts for online/offline, but not for capacity (RAM, disk, servers);
- is never used as a host. Server creation, quota and package nodes, moving and cloning, evacuation targets, the HTTP(S)
  relay, Nginx Proxy Manager, database hosts and the Pterodactyl import all refuse it (`PRECONDITION_FAILED
  NODE_DNS_ONLY`) or leave it out of their choices. Uptime checks may still run from it.

To make it a full node later, run `install.sh --node-only` again without `--dns-only` (or, on a joined node,
`curl -fsSL https://panel.example.com/join | sudo bash -s -- --full-node`). That starts Caddy and MariaDB and sets
`NODE_ROLE=full`; the panel switches the node to a full node at the next hello of the daemon. Turn on domain support for
the node in the panel if you want websites on it. The other way round (a full node becomes DNS-only) works only without
servers on it: move them first, then reinstall with `--dns-only`.

## Nodes at home: opening ports with UPnP

On **Admin, Nodes**, open a node and turn on **Open ports automatically**. The daemon then asks the home router to forward
the ports you choose: game servers, SFTP, websites (80 and 443) and mail. It is off by default and not needed on a VPS.

- Experimental: tested on one home router (KPN Box, SFTP). Game servers, websites and mail use the same code.
- UPnP must be on in the router. If it is, other devices in the network can often open ports too.
- The port of a game server is open while the server runs, starts, stops or sleeps, and closes about a minute after it goes off.
- Behind a proxy on the same node, the main port of a Minecraft server stays closed. Extra ports (Bedrock, voice chat) still open.
  With the proxy on another node the main port opens, because the proxy connects through it.
- All ports close when you delete the server or turn the option off. Ports are requested for one hour and renewed. Some
  routers only support permanent rules; turn the option off before you uninstall a node behind such a router.
- A rule made by someone else is never changed. The panel shows the port as already taken. If you
  forwarded it to this node yourself, that is fine.
- SSH, databases, the Caddy admin port and the daemon port are never opened. DNS (port 53) is not opened either.
- Only the default router of the machine is used. UPnP does not help behind a second router or when your provider shares one
  address between customers, and it does not change the firewall of the machine.
- "Open" means that the router accepted the rule. Use the reachability test to check from the internet.

## Transfers

Open a server in **Admin, Servers** and choose **Move to node**. The panel:

1. stops the server,
2. copies its data to the other node (including its databases),
3. starts it there again if it was running,
4. removes the source only after a successful copy.

Domains move along. Domains in a zone on the panel's own DNS are switched automatically: before the routes (and so the certificate
request) are created on the new node, the panel points the A/AAAA records (and CNAMEs to the old node's domain) at the new node with a
60-second TTL, and waits up to 75 seconds for the secondary nameservers to pick up the new serial. If the move fails, the records are
put back. Domains elsewhere are listed after the move: point their DNS records to the new node yourself. If a Velocity proxy referenced
the moved server, it is updated automatically and needs a restart to use the new address.

## Domains per node

Each node has its own domain (`NODE_DOMAIN`) for the console websocket, file transfers and certificates. Websites and game-server
domains are served by the Caddy on the node where the server runs. A node without usable ports 80/443 can send its HTTP(S) through
another node or run behind Nginx Proxy Manager; to empty a node for maintenance, use **Maintenance mode** and **Evacuate**. Both are
described in the [admin guide](admin-guide.md#nodes-adding-machines-join).

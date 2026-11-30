# Plans and billing

Plans let users get servers with fixed limits, either for free or paid monthly through Stripe or Mollie. Everything
is off by default; turn it on under **Admin, Settings, Billing** (`/admin/settings/billing`):

- **Plans enabled** shows the **Plans** page and lets you grant plans to users (**Admin, Billing**).
- **Users may pick free plans themselves**: without billing every plan is free; with billing on, plans with price 0 can
  always be picked.
- **Billing enabled** with a provider (Stripe or Mollie): paid plans create an invoice every month. Set the webhook URL
  shown on the settings page at the provider.

## Plans with several servers

A plan consists of **parts** plus a few things that count for the whole plan.

| Where | What |
|---|---|
| Per part | Type (game server or website), an optional name ("Lobby", "Webshop"), allowed templates, nodes (or automatic), memory, CPU, disk, databases, backups, ports (game servers only) and a **quantity** (for example 2 websites) |
| Whole plan | Name, description, mail (domains, mailboxes, aliases, storage, send limits), DNS zones, price, currency, visibility and order |

Examples:

- *Starter*: 1 Minecraft server (4 GB). One part, nothing else.
- *Combi*: 1 Minecraft server (4 GB) + 2 websites (512 MB) + mail for 2 domains + 1 DNS zone.
- *Mail only*: no parts, mail for 3 domains and 2 DNS zones. A plan without servers is allowed.

A plan has at most 20 servers (the sum of the quantities).

### Editing a plan

**Admin, Plans, New plan / Edit**. The summary at the top ("1 game server + 2 websites + mail 2 domains + 1 DNS zone")
updates as you edit. Use **Add game server** or **Add website** to add a part; every part needs at least one template
of its type. The arrows change the order (servers are created and shown in this order).

Changing a plan does not change existing servers: they keep the memory, CPU and disk they were created with. New limits
apply to new subscriptions; the database and backup limits of a part apply right away. A part that still has running
subscriptions cannot be removed or change type (`PLAN_ITEM_IN_USE`); change its limits or hide the plan instead.

### Ordering

On **Plans** the user sees each plan with its parts. After **Choose**, the order form has one block per server with a
name and, when the part allows several templates, a template. Plans with a single server look like before (one name,
one template). Free plans create the servers straight away; paid plans go to the payment page and the servers stay
suspended (`BILLING_UNPAID`) until the first invoice is paid. Admins grant plans under **Admin, Billing, Grant plan**
with the same form (also for hidden plans).

The panel picks a node per server: within the nodes of the part, websites only on nodes with domains, enough free memory
and disk and enough free ports. Every server is created with its own template, limits and ports.

### Partly delivered

When a server cannot be created (no node with enough room, or the node refused it), the other servers are **kept**:

- the subscription is marked **Partly delivered** (also for the user, under **Billing**, with the missing server marked
  *Not delivered*);
- admins get a notification *Plan only partly delivered* (inbox, admin webhook; preference *New kind of error*);
- under **Admin, Billing** the subscription shows all servers with the reason, and **Try again** creates the missing ones
  (for example after adding a node or freeing memory).

If not a single server can be created, nothing is ordered: no subscription, no invoice, and the user sees the error
(`NO_CAPACITY`).

### Lifecycle

Everything that happened to "the server" of a subscription now happens to **all** of its servers:

| Event | Effect on every server of the subscription |
|---|---|
| First invoice paid | Suspension `BILLING_UNPAID` lifted, servers started |
| Invoice overdue for *suspend after* days | Stopped and suspended (`BILLING_OVERDUE`); paying lifts it again |
| Cancelled, end of period reached | Suspended (`SUBSCRIPTION_ENDED`) |
| *Delete after* days (optional) | Deleted |
| Never paid (first invoice expired) | Deleted, invoice void |
| User cancels a free plan with *delete servers too* | Deleted (confirm with the server name, or the plan name for several servers) |

A user may delete one server of a plan; the subscription keeps running with the others. When every delivered server is
gone, the subscription ends. Plans without servers (mail/DNS only) never end that way.

**My servers** marks each server that belongs to a running plan with a *Plan &lt;name&gt;* badge. Plan servers do not
count towards a user's own quota, and their owners cannot change their limits.

### Upgrading and downgrading (not yet)

Moving a subscription to another plan does not exist yet. Planned behaviour: parts that match (same part, or same type)
get the new limits, new parts are created, and servers of parts that disappear are only removed after the user confirms.
Until then: cancel the old subscription and order the new plan, or grant the new plan and move data by hand.

## Data model

- `plans`: name, description, mail, DNS, price, visibility, order.
- `plan_items`: the parts (`type`, `label`, `template_ids`, `node_ids`, limits, `quantity`, `position`).
- `subscriptions`: user ↔ plan, status and billing period.
- `subscription_servers`: one row per server of a subscription (part, slot, chosen name/template/variables, `server_id`,
  `provisioned_at`, `last_error`). Delivered = `server_id` set; not delivered = `provisioned_at` empty (retry possible);
  removed = `provisioned_at` set but `server_id` empty.

Migration `0061_plan_items` turned every existing plan into one part with its old type and limits, and every existing
subscription into one row in `subscription_servers` with its server, so nothing changed for existing customers.

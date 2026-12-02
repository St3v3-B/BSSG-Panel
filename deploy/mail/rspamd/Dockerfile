# Rspamd for the mail module (compose profile `mail`). Build context: deploy/mail.
# Official image plus: a DKIM key directory owned by rspamd (volume mail-dkim takes over the owner) and an
# entrypoint that points the resolver at the Unbound container (blacklists refuse public resolvers).
# Configuration: deploy/mail/rspamd/local.d read-only on /etc/rspamd/local.d.
FROM rspamd/rspamd:4.3.1
USER root
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
 && rm -rf /var/lib/apt/lists/*
RUN mkdir -p /var/lib/rspamd/dkim && chown 11333:11333 /var/lib/rspamd/dkim && chmod 0750 /var/lib/rspamd/dkim \
    && touch /var/lib/rspamd/dkim/selectors.map /var/lib/rspamd/dkim/quarantine-allow.map /var/lib/rspamd/dkim/ratelimit.map /var/lib/rspamd/dkim/lists.map \
    && chown 11333:11333 /var/lib/rspamd/dkim/selectors.map /var/lib/rspamd/dkim/quarantine-allow.map /var/lib/rspamd/dkim/ratelimit.map /var/lib/rspamd/dkim/lists.map
COPY rspamd/entrypoint.sh /usr/local/bin/mail-entrypoint
COPY rspamd/mail-reload.sh /usr/local/bin/mail-reload
# Display name from the panel in From (prefilter, before DKIM signing) and the quarantine/trace postfilter;
# loaded by rules/rspamd.lua.
COPY rspamd/rspamd.local.lua /etc/rspamd/rspamd.local.lua
# Members-only distribution lists (dofile from rspamd.local.lua).
COPY rspamd/panel-lists.lua /etc/rspamd/panel-lists.lua
RUN chmod 755 /usr/local/bin/mail-entrypoint /usr/local/bin/mail-reload && chmod 644 /etc/rspamd/rspamd.local.lua /etc/rspamd/panel-lists.lua
USER 11333:11333
ENTRYPOINT ["/usr/local/bin/mail-entrypoint"]
CMD ["/usr/bin/rspamd", "-f"]

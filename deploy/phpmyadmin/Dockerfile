# phpMyAdmin voor het panel: de officiele image (versie gepind) met onze configuratie, het single-sign-on-script
# en het thema "harbor" (gebaseerd op het ingebouwde Bootstrap-thema, zie themes/harbor/README.md).
# Alles zit in de image, zodat een upgrade van het panel ook dit onderdeel bijwerkt.
FROM composer:2.10.3 AS composer

FROM phpmyadmin:5.2.3-apache AS base
# The upstream image ships a compiler and development headers. phpMyAdmin uses the already compiled PHP extensions.
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
 && DEBIAN_FRONTEND=noninteractive apt-get purge -y --auto-remove linux-libc-dev libc6-dev gcc g++ cpp make dpkg-dev autoconf re2c pkgconf file gnupg dirmngr \
 && rm -rf /var/lib/apt/lists/*

FROM base AS dependencies
# Update dependencies within phpMyAdmin's existing constraints until upstream ships a patched release.
RUN --mount=type=bind,from=composer,source=/usr/bin/composer,target=/usr/local/bin/composer \
    apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git unzip \
 && COMPOSER_ALLOW_SUPERUSER=1 composer --working-dir=/var/www/html update \
      twig/twig:3.31.1 paragonie/sodium_compat:1.25.0 \
      symfony/cache:5.4.57 symfony/expression-language:5.4.57 symfony/process:5.4.54 \
      symfony/config:5.4.56 symfony/filesystem:5.4.56 \
      --with-all-dependencies --minimal-changes --no-dev --no-plugins --no-scripts --no-interaction

FROM base
RUN --mount=type=bind,from=dependencies,source=/var/www/html,target=/tmp/updated-deps \
    rm -rf /var/www/html/vendor \
 && cp -a /tmp/updated-deps/vendor /tmp/updated-deps/composer.lock /var/www/html/

# Thema: kopie van het Bootstrap-thema met onze css en afbeeldingen eroverheen.
COPY themes/harbor /tmp/harbor
RUN set -eu; \
    cd /var/www/html/themes; \
    cp -r bootstrap harbor; \
    cp -r /tmp/harbor/img/. harbor/img/; \
    cp /tmp/harbor/theme.json harbor/theme.json; \
    cat /tmp/harbor/css/overrides.css >> harbor/css/theme.css; \
    cat /tmp/harbor/css/overrides.css >> harbor/css/theme.rtl.css; \
    rm -f harbor/css/theme.css.map harbor/css/theme.rtl.css.map; \
    rm -rf /tmp/harbor; \
    chown -R root:root harbor; \
    chmod -R a+rX harbor

# De entrypoint schrijft anders zelf een willekeurig blowfish-geheim naar /etc/phpmyadmin; dat lukt niet zonder
# DAC_OVERRIDE (de map is van www-data). Ons geheim komt uit PMA_BLOWFISH_SECRET (config.user.inc.php).
RUN printf '<?php\n// blowfish_secret: zie config.user.inc.php\n' > /etc/phpmyadmin/config.secret.inc.php \
 && chown root:www-data /etc/phpmyadmin/config.secret.inc.php && chmod 0640 /etc/phpmyadmin/config.secret.inc.php

# Gelijk aan LoginCookieValidity (3600), anders waarschuwt phpMyAdmin op de startpagina.
RUN printf 'session.gc_maxlifetime=3600\n' > /usr/local/etc/php/conf.d/panel-session.ini

COPY config.user.inc.php panel-servers.inc.php /etc/phpmyadmin/
COPY signon.php panel-unreachable.php panel-theme.js panel-return.js panel-return.html /var/www/html/
# Thema van het panel volgen vóór de eerste paint: panel-theme.js bovenaan elke <head> (versie is gepind; de
# grep faalt de build als de template ooit verandert).
RUN set -eu; t=/var/www/html/templates/header.twig; \
    sed -i 's|^<head>$|<head>\n  <script src="{{ base_dir }}panel-theme.js?{{ version }}"></script>|' "$t"; \
    grep -q 'panel-theme.js' "$t"
RUN set -e; for f in /etc/phpmyadmin/config.user.inc.php /etc/phpmyadmin/panel-servers.inc.php /var/www/html/signon.php /var/www/html/panel-unreachable.php; do php -l "$f" >/dev/null; done
RUN chmod 0644 /etc/phpmyadmin/config.user.inc.php /etc/phpmyadmin/panel-servers.inc.php /var/www/html/signon.php /var/www/html/panel-unreachable.php /var/www/html/panel-theme.js /var/www/html/panel-return.js /var/www/html/panel-return.html \
 && rm -rf /var/www/html/doc /var/www/html/ChangeLog /var/www/html/README /var/www/html/LICENSE

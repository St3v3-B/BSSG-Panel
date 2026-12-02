# phpMyAdmin voor het panel: de officiele image (versie gepind) met onze configuratie, het single-sign-on-script
# en het thema "harbor" (gebaseerd op het ingebouwde Bootstrap-thema, zie themes/harbor/README.md).
# Alles zit in de image, zodat een upgrade van het panel ook dit onderdeel bijwerkt.
FROM phpmyadmin:5.2.3-apache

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

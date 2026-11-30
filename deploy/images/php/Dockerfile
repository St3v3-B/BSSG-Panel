# PHP-image voor de webtemplates (templates/web/php-*.yaml): serversideup/php met de extensies
# mysqli, gd, intl en exif al gebouwd, zodat de installatie van een site niets hoeft te compileren.
#
#   docker build --build-arg PHP_VERSION=8.3 -t ghcr.io/harbor-panel/harbor-php:8.3 deploy/images/php
#
# De extensies staan in /usr/local/lib/php/panel-ext/ en worden NIET via conf.d geladen: de
# startup van de template zet ze per site aan (en laat weg wat in php/.disabled-extensions staat).
# Verder gedraagt de image zich als de basis; de daemon gebruikt alleen de binaries (nginx,
# php-fpm, php) en draait als uid 1000 met een read-only rootfs. PHP_VERSION (env van de basis)
# blijft staan: daarop kijkt image_version_env.
#
# /usr/local/share/panel-icu wijst naar de ICU-data van de image (vast pad, ook na een
# ICU-update van de basis). De sites hebben ICU_DATA=/home/container/.php/icu in hun env; de
# template maakt daar een symlink naar dit pad van.
#
# De build-deps heten bewust .phpize-deps: dan laten docker-php-ext-configure/-install ze staan
# (hun eigen `apk del --no-network` faalt op de nginx@nginx-repository van de basis).
ARG PHP_VERSION=8.3
FROM serversideup/php:${PHP_VERSION}-fpm-nginx-alpine

USER root
RUN set -eux; \
    apk add --no-cache --virtual .phpize-deps $PHPIZE_DEPS \
      libpng-dev libjpeg-turbo-dev freetype-dev libwebp-dev icu-dev; \
    docker-php-ext-configure gd --with-freetype --with-jpeg --with-webp >/dev/null; \
    docker-php-ext-install -j"$(nproc)" mysqli gd intl exif >/dev/null; \
    dir="$(php-config --extension-dir)"; \
    mkdir -p /usr/local/lib/php/panel-ext; \
    for e in mysqli gd intl exif; do \
      mv "$dir/$e.so" /usr/local/lib/php/panel-ext/; \
      rm -f "/usr/local/etc/php/conf.d/docker-php-ext-$e.ini"; \
    done; \
    runDeps="$(scanelf --needed --nobanner --format '%n#p' --recursive /usr/local/lib/php/panel-ext \
      | tr ',' '\n' | sort -u \
      | awk 'system("[ -e /usr/local/lib/" $1 " ]") == 0 { next } { print "so:" $1 }')"; \
    apk add --no-cache $runDeps icu-data-full; \
    ln -s "$(dirname /usr/share/icu/*/icudt*.dat)" /usr/local/share/panel-icu; \
    apk del --no-cache .phpize-deps; \
    docker-php-source delete; \
    rm -rf /tmp/* /usr/src/php /usr/src/php.tar.xz.extracted; \
    php -r 'exit(extension_loaded("mysqli") ? 1 : 0);'; \
    ICU_DATA=/usr/local/share/panel-icu php $(for f in /usr/local/lib/php/panel-ext/*.so; do printf -- '-d extension=%s ' "$f"; done) \
      -r 'echo (new NumberFormatter("nl_NL", NumberFormatter::DECIMAL))->format(1.5), " ", function_exists("mysqli_connect") && function_exists("imagewebp") && function_exists("exif_read_data") ? "ok" : "";' \
      | grep -qx '1,5 ok'
USER www-data

LABEL org.opencontainers.image.source="https://github.com/harbor-panel/Harbor-Panel" \
      org.opencontainers.image.description="serversideup/php fpm-nginx-alpine with mysqli, gd, intl and exif prebuilt for the panel's PHP site templates" \
      org.opencontainers.image.licenses="MIT"

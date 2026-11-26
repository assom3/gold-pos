# Gold POS — حاوية التطوير (GitHub Codespaces / Dev Containers)
# Node.js 22 LTS + عميل MySQL 8.4 الرسمي (mysql / mysqldump / mysqladmin) للنسخ الاحتياطي والاستعادة.
FROM mcr.microsoft.com/devcontainers/javascript-node:1-22-bookworm

# عميل MySQL الرسمي بنفس إصدار الخادم (8.4 LTS). لا نستعمل عميل MariaDB من Debian لأن
# نسخه تبدأ بسطر "sandbox mode" خاص بـ MariaDB لا يقبله عميل MySQL عند الاستعادة على Windows.
ARG MYSQL_CLIENT_VERSION=8.4.11
ARG MYSQL_CLIENT_SHA256=383f54e124d5f325d67f0c6912a8f96814eedc761a17ea30112e52fa4cc6b143

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends xz-utils ca-certificates curl libncurses6 tzdata; \
    rm -rf /var/lib/apt/lists/*; \
    arch="$(uname -m)"; \
    if [ "$arch" = "x86_64" ]; then \
      file="mysql-${MYSQL_CLIENT_VERSION}-linux-glibc2.28-x86_64-minimal.tar.xz"; \
      curl -fsSL -o /tmp/mysql.tar.xz "https://cdn.mysql.com/Downloads/MySQL-8.4/${file}" \
        || curl -fsSL -o /tmp/mysql.tar.xz "https://cdn.mysql.com/archives/mysql-8.4/${file}"; \
      echo "${MYSQL_CLIENT_SHA256}  /tmp/mysql.tar.xz" | sha256sum -c -; \
      mkdir -p /opt/mysql-client; \
      tar -xJf /tmp/mysql.tar.xz -C /opt/mysql-client --strip-components=1 --wildcards \
        '*/bin/mysql' '*/bin/mysqldump' '*/bin/mysqladmin' \
        '*/lib/private/libssl.so*' '*/lib/private/libcrypto.so*'; \
      rm /tmp/mysql.tar.xz; \
      for b in mysql mysqldump mysqladmin; do ln -sf "/opt/mysql-client/bin/$b" "/usr/local/bin/$b"; done; \
      mysqldump --version; \
    else \
      echo "⚠ معمارية $arch: لا توجد حزمة MySQL client رسمية مصغّرة، نستعمل عميل Debian"; \
      apt-get update; apt-get install -y --no-install-recommends default-mysql-client; rm -rf /var/lib/apt/lists/*; \
    fi

FROM node:20-alpine

# Install speedtest-cli (Ookla official) + curl + iputils (ping)
RUN apk add --no-cache curl bash iputils bind-tools && \
    # Install official Ookla speedtest CLI for Alpine/musl
    curl -s https://install.speedtest.net/app/cli/install.rpm.sh 2>/dev/null | bash 2>/dev/null || \
    # Fallback: install from direct binary
    (curl -LO "https://install.speedtest.net/app/cli/ookla-speedtest-1.2.0-linux-x86_64.tgz" 2>/dev/null && \
     tar -xzf ookla-speedtest*.tgz -C /usr/local/bin speedtest 2>/dev/null && \
     rm -f ookla-speedtest*.tgz) || true

WORKDIR /app
COPY package.json .
RUN npm install --production
COPY index.js .

EXPOSE 3030
CMD ["node", "index.js"]

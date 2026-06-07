# =============================================================
#  mqtt-broker/Dockerfile
# =============================================================

FROM node:20-alpine

WORKDIR /app

# Copia i file delle dipendenze e installa i pacchetti
COPY package.json ./
RUN npm install --production

# Copia il codice sorgente
COPY index.js ./

# Porta MQTT
EXPOSE 1883

CMD ["node", "index.js"]

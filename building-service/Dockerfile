FROM node:20-alpine
WORKDIR /app
COPY package.json ./
RUN npm install --production
COPY index.js ./
RUN mkdir -p /app/uploads
EXPOSE 3020
CMD ["node", "index.js"]

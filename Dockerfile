FROM node:20-alpine

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY hinge-bot/ ./hinge-bot/

CMD ["node", "hinge-bot/index.js"]

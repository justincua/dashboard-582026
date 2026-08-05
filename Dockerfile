FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
RUN npm install --omit=dev
COPY . .
RUN mkdir -p /data/daily && chown -R node:node /app /data
USER node
EXPOSE 3000
CMD ["node", "src/server.js"]

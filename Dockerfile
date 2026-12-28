FROM node:22-alpine
WORKDIR /app
COPY package.json index.mjs ./
RUN npm install --omit=dev
ENTRYPOINT ["node", "index.mjs"]

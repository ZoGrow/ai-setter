FROM node:22-slim
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production DATABASE_PATH=/data/setter.db
VOLUME /data
EXPOSE 3000
CMD ["npx", "tsx", "src/index.ts"]

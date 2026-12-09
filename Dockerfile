FROM node:22-slim
WORKDIR /app
# Build tools so better-sqlite3 can compile if no prebuilt binary is available.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package*.json ./
RUN npm ci --omit=dev
COPY tsconfig.json ./
COPY src ./src
ENV NODE_ENV=production DATABASE_PATH=/data/setter.db
EXPOSE 3000
CMD ["npx", "tsx", "src/index.ts"]

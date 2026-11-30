# Stage 1: compile the server
FROM node:24-slim AS server-build
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci
COPY server/ ./
RUN npm run build

# Stage 2: runtime - API plus the web dashboard (plain files, no build step), one process, one port
FROM node:24-slim
# ffmpeg: a copy of each video that plays in every browser (server/src/videoCopy.ts; the owner, 2026-11-18)
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=server-build /app/server/package*.json ./
RUN npm ci --omit=dev
COPY --from=server-build /app/server/dist ./dist
COPY server/web ./web
# the USDA soil map, one file per county (server/scripts/soils-build.mjs; src/soils.ts)
COPY server/soils ./soils
COPY server/seed ./seed
ENV NODE_ENV=production
EXPOSE 4000
CMD ["node", "dist/index.js"]

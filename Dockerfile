# Stage 1: compile the server
FROM node:24-slim AS server-build
WORKDIR /app/server
COPY server/package*.json ./
RUN npm ci
COPY server/ ./
RUN npm run build

# Stage 2: runtime - API plus the web dashboard (plain files, no build step), one process, one port
FROM node:24-slim
WORKDIR /app
COPY --from=server-build /app/server/package*.json ./
RUN npm ci --omit=dev
COPY --from=server-build /app/server/dist ./dist
COPY server/web ./web
COPY server/seed ./seed
ENV NODE_ENV=production
EXPOSE 4000
CMD ["node", "dist/index.js"]

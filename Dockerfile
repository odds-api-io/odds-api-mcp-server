# syntax=docker/dockerfile:1
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci
COPY src ./src
RUN npm run build

FROM node:22-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY LICENSE README.md CHANGELOG.md ./
COPY skills ./skills
USER node
EXPOSE 8080
# Local stdio server by default: docker run -i -e ODDS_API_KEY=... odds-api-mcp-server
# Hosted Streamable HTTP server with OAuth: override the command with `node dist/http.js` (see README).
CMD ["node", "dist/index.js"]

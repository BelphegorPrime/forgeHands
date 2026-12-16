# Builder: installs the dev dependencies, fails the build on a type error and compiles the backend to dist/src.
# The runtime gets the compiled backend and the built dashboard.
FROM node:26-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.build.json ./
RUN npm ci
COPY src ./src
COPY test ./test
COPY tools ./tools
COPY ui ./ui
COPY openapi.yaml ./openapi.yaml
RUN npm run typecheck && npm run ui:build && npm run build

# Runtime: Node runs the compiled backend, with only the locked production dependencies.
FROM node:26-alpine
WORKDIR /app
RUN apk add --no-cache git
RUN mkdir -p /app/data && chown -R node:node /app/data
COPY --chown=node:node package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=builder --chown=node:node /app/dist/src ./dist/src
COPY --from=builder --chown=node:node /app/dist/dashboard ./dist/dashboard
COPY --from=builder --chown=node:node /app/openapi.yaml ./openapi.yaml
USER node
ENV NODE_ENV=production
ENV FORGEHANDS_CONFIG_FILE=/app/data/config.yaml
EXPOSE 8080
CMD ["node", "dist/src/index.js"]

FROM grafana/k6:0.54.0 AS k6
FROM node:22-alpine
RUN apk add --no-cache python3 bash curl
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN npm install -g pnpm@11.25.0 && pnpm install --frozen-lockfile
COPY --from=k6 /usr/bin/k6 /usr/local/bin/k6
COPY kit-avaliacao ./kit-avaliacao
WORKDIR /app/kit-avaliacao
CMD ["node", "etiquete/observer.mjs"]

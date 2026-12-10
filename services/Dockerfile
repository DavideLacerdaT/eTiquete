FROM node:22-alpine AS dependencies
WORKDIR /app
RUN npm install -g pnpm@11.25.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY services ./services
COPY shared ./shared

FROM dependencies AS test
COPY frontend ./frontend
COPY tests ./tests
COPY contracts ./contracts
COPY scripts ./scripts
COPY kit-avaliacao ./kit-avaliacao
COPY .prettierrc* .editorconfig ./
CMD ["pnpm", "test"]

FROM dependencies AS production-dependencies
RUN pnpm prune --prod

FROM node:22-alpine AS runtime
WORKDIR /app
COPY --from=production-dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY services ./services
COPY shared ./shared
ENV HOST=0.0.0.0
USER node
CMD ["node", "services/server.mjs"]

# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# The demo seller image. Build from the repository root:
#   docker build -f apps/demo-seller/Dockerfile -t rail402-demo-seller .
ARG NODE_IMAGE=node:24.19.0-trixie-slim@sha256:ab3eebe934147fee049b5eb83c570f68c849a13c930bdfa482de99fcdfa3b3de

FROM ${NODE_IMAGE} AS build
RUN npm install --global pnpm@11.22.0 && npm cache clean --force
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@rail402.dev/demo-seller..."
# The seller runs its own TypeScript directly; the workspace packages it imports are built to dist.
RUN pnpm --filter "@rail402.dev/demo-seller^..." run build
# A self-contained copy of the seller with production dependencies only. Node runs its TypeScript directly.
RUN pnpm --filter @rail402.dev/demo-seller deploy --prod --legacy /out
# The deploy resolves again: every package it installed must be the one the lockfile holds.
RUN node tools/license-gate/src/deployed-lockfile.ts pnpm-lock.yaml /out

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8080
CMD ["node", "src/main.ts"]

# syntax=docker/dockerfile:1.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e
# The Playground image: the server and the built page. Build from the repository root:
#   docker build -f apps/playground/Dockerfile -t rail402-playground .
ARG NODE_IMAGE=node:24.19.0-trixie-slim@sha256:ab3eebe934147fee049b5eb83c570f68c849a13c930bdfa482de99fcdfa3b3de

FROM ${NODE_IMAGE} AS build
RUN npm install --global pnpm@11.22.0 && npm cache clean --force
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile --filter "@rail402.dev/playground..."
# The server runs its own TypeScript directly; the workspace packages it imports are built to dist.
RUN pnpm --filter-prod "@rail402.dev/playground^..." run build
# The page, built from the workspace sources into web/dist.
RUN pnpm --filter @rail402.dev/playground run build
# A self-contained copy of the server and the page with production dependencies only.
RUN pnpm --filter @rail402.dev/playground deploy --prod --legacy /out \
  && test -f /out/web/dist/index.html
# The deploy resolves again: every package it installed must be the one the lockfile holds.
RUN node tools/license-gate/src/deployed-lockfile.ts pnpm-lock.yaml /out

FROM ${NODE_IMAGE} AS runtime
ARG RAIL402_COMMIT=""
ENV NODE_ENV=production \
    PORT=8080 \
    RAIL402_COMMIT=${RAIL402_COMMIT}
WORKDIR /app
COPY --from=build --chown=node:node /out ./
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "src/main.ts"]

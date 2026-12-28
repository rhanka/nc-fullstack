FROM node:22-bookworm-slim AS dev

WORKDIR /app/backend-ts

COPY backend-ts/package.json /app/backend-ts/package.json
COPY backend-ts/package-lock.json /app/backend-ts/package-lock.json
RUN npm ci

ENV PORT=8000

EXPOSE 8000

CMD ["node", "--experimental-strip-types", "--watch", "src/server.ts"]

FROM node:22-bookworm-slim AS build

WORKDIR /app

COPY backend-ts/package.json /app/backend-ts/package.json
COPY backend-ts/package-lock.json /app/backend-ts/package-lock.json
RUN cd /app/backend-ts && npm ci

COPY backend-ts /app/backend-ts
COPY shared /app/shared
COPY api/src /app/api/src
# Runtime corpora are intentionally not baked into the image. They are
# downloaded into a shared pod volume at start and exposed through DATA_ROOT
# (see spec/SPEC_RUNTIME_DATA_S3.md).

FROM node:22-bookworm-slim

WORKDIR /app

COPY --from=build /app/backend-ts /app/backend-ts
COPY --from=build /app/shared /app/shared
COPY --from=build /app/api/src /app/api/src

WORKDIR /app/backend-ts

ENV PORT=8000

EXPOSE 8000

CMD ["node", "--experimental-strip-types", "src/server.ts"]

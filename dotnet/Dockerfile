# The sample worker for a host that runs containers (render.yaml). Build from the repository's root:
#   docker build -f dotnet/Dockerfile -t resourcegraph-worker .

# /version.json, with the same script as the site. HealthKit writes it, and has no dependencies of its own: unpacking
# the vendored archive is enough.
FROM node:22-alpine AS version
WORKDIR /repo
# Render hands its variables over as build arguments of the same name.
ARG RENDER_GIT_COMMIT
ARG RENDER_GIT_BRANCH
COPY package.json ./
COPY scripts/version-file.mjs scripts/
COPY vendor/sjoerdvanloon-healthkit-*.tgz /tmp/healthkit/
RUN mkdir -p node_modules/@sjoerdvanloon/healthkit && \
  tar -xzf /tmp/healthkit/*.tgz --strip-components=1 -C node_modules/@sjoerdvanloon/healthkit
RUN BUILD_COMMIT="$RENDER_GIT_COMMIT" BUILD_REF="$RENDER_GIT_BRANCH" BUILD_ENVIRONMENT=production \
  node scripts/version-file.mjs ResourceGraphWorker /out

FROM mcr.microsoft.com/dotnet/sdk:10.0-alpine AS build
WORKDIR /repo
COPY dotnet dotnet
RUN dotnet publish dotnet/samples/CaseManagement.Worker -c Release -o /app

FROM mcr.microsoft.com/dotnet/aspnet:10.0-alpine
# The PostgreSQL client looks for Kerberos at start and complains when it is not there.
RUN apk add --no-cache krb5-libs
WORKDIR /app
COPY --from=build /app .
COPY --from=version /out/version.json .
# Off this computer it never answers without a key. The host ends https in front of it, so believe what it says about that.
ENV ARRANGE_REQUIRE_KEYS=on ASPNETCORE_FORWARDEDHEADERS_ENABLED=true ASPNETCORE_HTTP_PORTS=
USER $APP_UID
CMD ["sh", "-c", "exec ./CaseManagement.Worker --urls http://0.0.0.0:${PORT:-10000}"]

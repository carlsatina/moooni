# moooni-agent container image (linux/amd64, linux/arm64). Runs as a non-root user.
#   docker run -d --name moooni-agent --restart unless-stopped \
#     -e MOOONI_URL=https://monitor.example.com -e MOOONI_API_KEY=mk_agt_… -e MOOONI_HOST_ROOT=/host \
#     -v /:/host:ro -v /var/run/docker.sock:/var/run/docker.sock:ro --group-add "$(stat -c %g /var/run/docker.sock)" \
#     --pid host -v moooni-agent:/var/lib/moooni-agent moooni-agent
FROM --platform=$BUILDPLATFORM golang:1.23-alpine AS build
ARG TARGETOS TARGETARCH VERSION=dev
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY . .
RUN CGO_ENABLED=0 GOOS=$TARGETOS GOARCH=$TARGETARCH go build -trimpath -ldflags "-s -w -X main.version=$VERSION" -o /out/moooni-agent ./cmd/moooni-agent \
 && mkdir -p /out/state

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /out/moooni-agent /usr/local/bin/moooni-agent
COPY --from=build --chown=65532:65532 /out/state /var/lib/moooni-agent
ENV MOOONI_BUFFER_DIR=/var/lib/moooni-agent/buffer
VOLUME /var/lib/moooni-agent
USER 65532:65532
ENTRYPOINT ["/usr/local/bin/moooni-agent"]

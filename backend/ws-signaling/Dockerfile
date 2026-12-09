# Build stage
FROM golang:1.21-alpine AS builder

WORKDIR /app

# Install dependencies
RUN apk add --no-cache git

# Dependencies first, and ONLY the manifests, so this layer is cached until the
# dependency set itself changes. Source edits then rebuild from the next line down
# instead of re-resolving every module.
#
# go.sum is copied and NOT regenerated. It used to be `COPY go.mod ./` followed by
# `go mod tidy` after the source, which had three problems: go.sum is committed, so
# generating it discarded the hashes the repository had pinned; `tidy` can alter the
# dependency graph at build time, so the image was not reproducible from the tree; and
# running it after `COPY . .` meant every one-line source change re-downloaded all
# modules. With go.sum present, `go mod download` verifies each module against the
# recorded hash and refuses anything that does not match.
#
# Verified before changing: `GOFLAGS=-mod=readonly go mod download && go build ./cmd/server`
# succeeds against the committed go.mod/go.sum and leaves both files unmodified.
COPY go.mod go.sum ./
RUN go mod download

# Copy source code
COPY . .

# Build
RUN CGO_ENABLED=0 GOOS=linux go build -a -installsuffix cgo -o server ./cmd/server

# Production stage
FROM alpine:latest

RUN apk --no-cache add ca-certificates

WORKDIR /root/

# Copy binary from builder
COPY --from=builder /app/server .

# Expose port
EXPOSE 8443

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=5s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider http://localhost:8443/health || exit 1

# Run
CMD ["./server"]


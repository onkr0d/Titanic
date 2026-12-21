# Pinned: 3.25 brings ffmpeg 9.1, whose noise removal corrupts or crashes on many clip lengths.
# tests/e2e covers it, so try again when bumping.
# Builder Stage 
FROM python:3.15-alpine3.24 AS builder

# Set working dir for building
WORKDIR /app

# Install only build-time dependencies
RUN apk add --no-cache \
    build-base \
    libffi-dev \
    openssl-dev \
    python3-dev

# Copy and install Python packages into /install
COPY requirements.txt .
RUN pip install --no-cache-dir -U 'pip>=26.2.2' && \
    pip install --prefix=/install --no-cache-dir -r requirements.txt

# Copy only the application source files needed
COPY app.py .
COPY fileutils.py .
COPY playback.py .
COPY plays.py .
COPY sentry_setup.py .
COPY worker.py .
COPY hypercorn.toml .
COPY start.sh .
COPY jobs/ jobs/


# Runtime Stage 
FROM python:3.15-alpine3.24 AS runtime
WORKDIR /app

# Upgrade base image packages first so security fixes land without waiting for a new python tag
RUN apk upgrade --no-cache && \
    apk add --no-cache \
    ffmpeg \
    redis \
    curl \
    wget

# pip is build-only; its vendored urllib3/msgpack/setuptools are unpatched
RUN pip uninstall -y -q pip

# Download RNNoise model for audio processing
RUN mkdir -p /app/models && \
    wget -O /app/models/rnnoise-model.rnnn \
    https://github.com/GregorR/rnnoise-models/raw/master/somnolent-hogwash-2018-09-01/sh.rnnn

# Copy installed Python packages from builder
COPY --from=builder /install /usr/local

# Copy application code
COPY --from=builder /app/app.py .
COPY --from=builder /app/fileutils.py .
COPY --from=builder /app/playback.py .
COPY --from=builder /app/plays.py .
COPY --from=builder /app/sentry_setup.py .
COPY --from=builder /app/worker.py .
COPY --from=builder /app/hypercorn.toml .
COPY --from=builder /app/start.sh .
COPY --from=builder /app/jobs/ jobs/

# Copy Redis configuration
COPY redis.conf .

# Create a non-root user
RUN addgroup -g 1000 -S flask && \
    adduser -u 1000 -S flask -G flask

# Create Redis data directory with proper permissions
RUN mkdir -p /app/redis-data && \
    chown -R flask:flask /app/redis-data

# Create videos directories with proper permissions so named volume mounts work
RUN mkdir -p /app/videos/uncompressed /app/videos/compressed && \
    chown -R flask:flask /app/videos

# Ensure startup script is executable
RUN chmod u+x start.sh

# Add pip-installed binaries to PATH
ENV PATH=/usr/local/bin:$PATH

# Switch to non-root user
USER flask

# Expose the HTTP port only. Redis (6379) is loopback-only and must not be
# advertised or published off-host.
EXPOSE 5000

# Health check
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD curl -f http://localhost:5000/health || exit 1

# Launch entrypoint
CMD ["sh", "./start.sh"]
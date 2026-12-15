FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    DEBIAN_FRONTEND=noninteractive \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    YTDLP_PATH=/usr/local/bin/yt-dlp

# Install FFmpeg, Python3 (for yt-dlp), curl, certificates & Cyrillic-capable bold fonts
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    curl \
    ca-certificates \
    fonts-dejavu-core \
    fonts-liberation \
    && curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp \
    && chmod a+rx /usr/local/bin/yt-dlp \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

# Install Node dependencies first for fast Docker layer caching
COPY package*.json ./
RUN npm ci --omit=dev || npm install --omit=dev

# Copy project source, configs & media assets
COPY . .

# Persistent data folder (/app/data is mounted as a volume on BotHost Pro)
RUN mkdir -p /app/data/raw /app/data/rendered /app/data/approved /app/data/cookies /app/data/tmp /app/data/tessdata

EXPOSE 3333

CMD ["node", "src/index.js"]

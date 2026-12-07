FROM node:20-bookworm-slim

ENV NODE_ENV=production
ENV PORT=7860
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

# Dependências do sistema necessárias para Chromium (Patchright) e utilitários
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    fonts-liberation \
    libasound2 \
    libatk-bridge2.0-0 \
    libatk1.0-0 \
    libcups2 \
    libdbus-1-3 \
    libdrm2 \
    libgbm1 \
    libgtk-3-0 \
    libnspr4 \
    libnss3 \
    libpango-1.0-0 \
    libx11-6 \
    libx11-xcb1 \
    libxcb1 \
    libxcomposite1 \
    libxdamage1 \
    libxext6 \
    libxfixes3 \
    libxkbcommon0 \
    libxrandr2 \
    xdg-utils \
    && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
RUN npm ci --omit=dev && npm install -g tsx

# Instala o Chromium do Patchright
RUN npx patchright install chromium

COPY . .

RUN mkdir -p /app/artifacts && chmod -R 777 /app/artifacts /ms-playwright

EXPOSE 7860

CMD ["tsx", "automation-server.ts"]

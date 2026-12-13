FROM node:22-trixie-slim AS base
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl openssl && rm -rf /var/lib/apt/lists/*
FROM base AS native
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev unzip
COPY docker/tools.sh backend/scripts/rapidsnark-stdio.c ./
RUN sh tools.sh
FROM base AS app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright MP_COURSEWORK=1 MP_RAPIDSNARK_EXECUTABLE=/tools/mental-poker-rapidsnark PATH=/tools:$PATH
WORKDIR /app
COPY frontend-next/package*.json frontend-next/
RUN apt-get update && apt-get install -y --no-install-recommends \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 libdbus-1-3 libdrm2 libgbm1 \
    libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
    fonts-nanum fonts-liberation && rm -rf /var/lib/apt/lists/*
RUN npm --prefix frontend-next ci --no-audit --no-fund && frontend-next/node_modules/.bin/playwright install --only-shell chromium && rm -rf /root/.npm
COPY backend/package*.json backend/
COPY circuits/package*.json circuits/
COPY coursework/package*.json coursework/
RUN for pkg in backend circuits coursework; do npm --prefix "$pkg" ci --ignore-scripts --no-audit --no-fund || exit 1; done; rm -rf /root/.npm
COPY --from=native /tools /tools
COPY --chown=node:node circuits circuits
COPY --chown=node:node contracts contracts
COPY --chown=node:node backend backend
COPY --chown=node:node frontend-next frontend-next
COPY --chown=node:node coursework coursework
COPY --chown=node:node docker docker
RUN mkdir -p backend/.demo coursework/.runtime coursework/evidence && chown node:node frontend-next */package*.json backend/.demo coursework/.runtime frontend-next/public frontend-next/src/generated coursework/evidence
USER node
WORKDIR /app/coursework
CMD ["bash", "../docker/start.sh"]

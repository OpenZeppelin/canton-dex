# One image for the bootstrap, backend and frontend services, which share an npm workspace.
FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
USER node
WORKDIR /app
COPY --chown=node package.json package-lock.json ./
COPY --chown=node shared/package.json shared/
COPY --chown=node client/package.json client/
COPY --chown=node backend/package.json backend/
COPY --chown=node frontend/package.json frontend/
RUN npm ci --no-audit --no-fund
COPY --chown=node . .
# The backend and the frontend import the built output of these two packages.
RUN npm run build -w shared -w client

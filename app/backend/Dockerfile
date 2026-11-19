FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
WORKDIR /app/backend
RUN mkdir -p node_modules && chown node:node node_modules
USER node
EXPOSE 8080
CMD ["sh", "-ec", "npm ci --no-audit --no-fund && exec npm run dev"]

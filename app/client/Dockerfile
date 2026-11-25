FROM node:26.13.1-bookworm-slim@sha256:5df79989ed685e09f0a98019db4cebfb22fb9df1a53c0161664a011f7ff6b0f1
USER node
WORKDIR /app/client
COPY package*.json ./
RUN npm ci --no-audit --no-fund && mkdir dist
COPY . .
CMD ["npm", "run", "build"]

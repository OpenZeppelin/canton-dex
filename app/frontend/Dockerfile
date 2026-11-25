FROM dex-client
WORKDIR /app/frontend
COPY package*.json ./
RUN npm ci --no-audit --no-fund
COPY . .
CMD ["npm", "run", "dev", "--", "--host", "0.0.0.0"]

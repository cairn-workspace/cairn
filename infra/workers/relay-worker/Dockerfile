FROM node:24-alpine
WORKDIR /app
COPY . .
EXPOSE 8787
CMD ["npx", "--yes", "wrangler", "dev", "--ip", "0.0.0.0", "--port", "8787", "--local"]

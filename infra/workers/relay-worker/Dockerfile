FROM node:24-alpine
WORKDIR /app
COPY src ./src
ENV PORT=8787
ENV HOST=0.0.0.0
EXPOSE 8787
CMD ["node", "src/node-server.ts"]

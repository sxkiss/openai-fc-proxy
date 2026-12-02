FROM node:20-alpine
WORKDIR /app
COPY package.json index.js routes.json ./
COPY src ./src
ENV PORT=3003
ENV UPSTREAM_URL=http://host.docker.internal:8787
ENV ROUTES_FILE=/app/routes.json
EXPOSE 3003
CMD ["node", "index.js"]

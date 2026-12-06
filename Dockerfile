FROM node:22-alpine
WORKDIR /app
COPY package.json server.js ./
EXPOSE 10000
USER node
CMD ["node", "server.js"]

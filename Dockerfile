FROM node:24-alpine
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --chown=node:node server.mjs login.html index.html ./
USER node
EXPOSE 3000
CMD ["node", "server.mjs"]

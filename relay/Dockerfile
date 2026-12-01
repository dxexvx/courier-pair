FROM node:24-alpine@sha256:da569d43a16b0fb87cfd57abdbf55e8bf7175a19683ebca4328bbddb68061a4c
WORKDIR /srv/courier
COPY relay/package.json relay/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force
COPY app/link-identity.cjs ./app/link-identity.cjs
COPY relay/server.cjs ./relay/server.cjs
USER node
EXPOSE 8123
CMD ["node", "relay/server.cjs"]

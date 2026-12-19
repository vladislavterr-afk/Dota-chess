FROM node:24-alpine
WORKDIR /game
COPY package*.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit
COPY index.html build.cjs server.cjs ./
COPY assets/ assets/
COPY *.png *.gif *.webm ./
RUN node build.cjs && chmod -R a+rX /game
USER node
CMD ["node","server.cjs"]

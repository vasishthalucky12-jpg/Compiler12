FROM node:20-alpine

WORKDIR /app

COPY serve.js ./
COPY public ./public
COPY src/App.css ./src/App.css

EXPOSE 5173

CMD ["node", "serve.js"]

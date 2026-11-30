const http = require('node:http');

const { tratarRequisicao } = require('./rotas');

const port = Number.parseInt(process.env.PORT || '3000', 10);

const server = http.createServer(tratarRequisicao);

server.listen(port, '0.0.0.0', () => {
  console.log(`Backend listening on port ${port}`);
});
